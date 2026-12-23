import { errorMessage, type Log } from './log.js';
import { LOW_QUOTA_POLL_MS, QUOTA_RESERVE } from './settings.js';
import type { Storage } from './storage.js';
import type { Auth } from './api/auth.js';
import type { OnectaClient } from './api/client.js';
import { ApiError, AuthRequiredError, RateLimitedError } from './api/errors.js';
import { getValue, setValue, targetKey, type GatewayDevice, type Target, type Value } from './api/model.js';

const CACHE_FILE = 'devices-cache.json';
/** En dessous, un blocage (quota par minute) s'attend ; au-dessus (quota du jour), la commande est refusée tout de suite. */
const SHORT_BLOCK_MS = 60_000;

export interface CloudTimings {
  /** Attente avant d'envoyer une commande, pour regrouper les gestes sur un curseur. */
  debounceMs: number;
  /** Après une commande, le cloud peut renvoyer l'ancienne valeur pendant une à deux minutes. */
  settleMs: number;
  retryMs: number[];
  /** Une commande identique à une valeur lue il y a moins longtemps que ça n'est pas envoyée. */
  freshMs: number;
}

const DEFAULT_TIMINGS: CloudTimings = {
  debounceMs: 1_000,
  settleMs: 90_000,
  retryMs: [5_000, 20_000, 60_000],
  freshMs: 5 * 60_000,
};

interface Write {
  target: Target;
  value: Value;
  /** Dernière valeur connue du cloud, à restaurer si la commande échoue. */
  previous: unknown;
}

interface Cache {
  fetchedAt: number;
  blockedUntil: number;
  devices: GatewayDevice[];
}

export interface CloudOptions {
  client: OnectaClient;
  auth: Auth;
  storage: Storage;
  log: Log;
  pollMs: number;
  onUpdate: () => void;
  onAuthRequired: () => void;
  timings?: Partial<CloudTimings>;
}

/**
 * État des appareils : lecture périodique, commandes regroupées, reprise après panne.
 * Aucune erreur ne remonte d'ici, sauf depuis `write()` quand on sait d'avance que la commande ne partira pas.
 */
export class Cloud {
  devices: GatewayDevice[] = [];
  readonly #timings: CloudTimings;
  readonly #pending = new Map<string, Write>();
  /** Valeurs commandées récemment, qui priment sur ce que renvoie une lecture. */
  readonly #recent = new Map<string, Write & { until: number }>();
  readonly #missing = new Set<string>();
  #fetchedAt = 0;
  #failures = 0;
  #pollTimer?: NodeJS.Timeout;
  #flushTimer?: NodeJS.Timeout;
  #flushing = false;
  #lowQuota = false;
  #lastCount?: number;
  #stopped = false;

  constructor(private readonly options: CloudOptions) {
    this.#timings = { ...DEFAULT_TIMINGS, ...options.timings };
  }

  /** Recharge le dernier état connu : les accessoires marchent tout de suite, même si Daikin est en panne. */
  async restore(): Promise<void> {
    const cache = await this.options.storage.readJson<Cache>(CACHE_FILE);
    if (!cache || !Array.isArray(cache.devices)) {
      return;
    }
    this.devices = cache.devices;
    this.#fetchedAt = Number(cache.fetchedAt) || 0;
    this.options.client.blockedUntil = Number(cache.blockedUntil) || 0;
  }

  /** Lance la lecture périodique. Un état encore frais évite de gaspiller un appel à chaque redémarrage. */
  start(): void {
    const age = Date.now() - this.#fetchedAt;
    const wait = age >= 0 && age < this.options.pollMs && this.devices.length > 0 ? this.options.pollMs - age : 0;
    this.#schedule(Math.max(wait, this.options.client.blockedUntil - Date.now()));
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#pollTimer);
    clearTimeout(this.#flushTimer);
  }

  /** Applique la valeur localement et programme son envoi. Lève une erreur si l'envoi est impossible pour l'instant. */
  write(target: Target, value: Value): void {
    if (!this.options.auth.authorized) {
      throw new AuthRequiredError('connexion au compte Daikin nécessaire');
    }
    if (this.options.client.blockedUntil > Date.now() + SHORT_BLOCK_MS) {
      throw new RateLimitedError(this.options.client.blockedUntil);
    }
    const key = targetKey(target);
    const previous = this.#pending.has(key) ? this.#pending.get(key)!.previous : getValue(this.devices, target);
    this.#pending.set(key, { target, value, previous });
    setValue(this.devices, target, value);
    this.#notify();
    clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => void this.#flush(), this.#timings.debounceMs);
  }

  async #flush(): Promise<void> {
    if (this.#flushing) {
      return;
    }
    this.#flushing = true;
    let sent = false;
    try {
      for (let next = this.#pending.entries().next(); !next.done; next = this.#pending.entries().next()) {
        const [key, write] = next.value;
        this.#pending.delete(key);
        const fresh = Date.now() - this.#fetchedAt < this.#timings.freshMs;
        if (write.value === write.previous && fresh) {
          continue;
        }
        this.#recent.set(key, { ...write, until: Infinity });
        if (await this.#send(key, write)) {
          sent = true;
          this.#recent.set(key, { ...write, until: Date.now() + this.#timings.settleMs });
        } else {
          this.#recent.delete(key);
          this.#revert(key, write);
        }
      }
    } finally {
      this.#flushing = false;
    }
    if (sent) {
      await this.#saveCache();
      if (!this.#inReserve()) {
        // Une seconde de marge : la relecture doit tomber après l'expiration de #recent.
        this.#schedule(this.#timings.settleMs + 1_000);
      }
    }
  }

  async #send(key: string, { target, value }: Write): Promise<boolean> {
    const label = `${target.characteristic}${target.path ? ` (${target.path.split('/').at(-1)})` : ''} = ${value}`;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.options.client.patch(target, value);
        this.options.log.info(`Commande envoyée : ${label}`);
        return true;
      } catch (err) {
        const blockedMs = err instanceof RateLimitedError ? Math.max(0, err.until - Date.now()) + 100 : 0;
        const retry = this.#timings.retryMs[attempt];
        const delay = retry === undefined ? undefined : blockedMs || retry;
        const hopeless = blockedMs > SHORT_BLOCK_MS + 1_000 || err instanceof AuthRequiredError
          || (err instanceof ApiError && err.permanent);
        if (hopeless || delay === undefined || this.#stopped) {
          this.options.log.error(`Commande abandonnée : ${label} — ${errorMessage(err)}`);
          if (err instanceof AuthRequiredError) {
            this.options.onAuthRequired();
          }
          return false;
        }
        this.options.log.warn(`Commande ${label} en échec (${errorMessage(err)}), nouvel essai dans ${Math.ceil(delay / 1000)} s`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        // L'utilisateur a changé d'avis entre-temps : la nouvelle valeur suit dans la file.
        if (this.#pending.has(key)) {
          return false;
        }
      }
    }
  }

  #revert(key: string, write: Write): void {
    const newer = this.#pending.get(key);
    if (newer) {
      newer.previous = write.previous;
    } else if (write.previous !== undefined) {
      setValue(this.devices, write.target, write.previous as Value);
      this.#notify();
    }
  }

  #schedule(delayMs: number): void {
    clearTimeout(this.#pollTimer);
    if (!this.#stopped) {
      this.#pollTimer = setTimeout(() => void this.#poll(), Math.max(0, delayMs));
    }
  }

  async #poll(): Promise<void> {
    const { client, log, pollMs } = this.options;
    try {
      const devices = await client.getDevices();
      this.#fetchedAt = Date.now();
      if (this.#failures > 0) {
        log.info('Connexion au cloud Daikin rétablie');
      }
      this.#failures = 0;
      this.#reportCount(devices.length);
      this.#merge(devices);
      await this.#saveCache(devices);
      this.#notify();
      this.#schedule(this.#inReserve() ? Math.max(LOW_QUOTA_POLL_MS, pollMs) : pollMs);
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.options.onAuthRequired();
        return;
      }
      if (err instanceof RateLimitedError) {
        log.warn(`Lecture suspendue : ${errorMessage(err)}`);
        await this.#saveCache();
        this.#schedule(err.until - Date.now() + 5_000);
        return;
      }
      this.#failures++;
      const delay = Math.min(60_000 * 2 ** (this.#failures - 1), pollMs);
      const message = `Cloud Daikin injoignable : ${errorMessage(err)}. Dernier état conservé, nouvel essai dans ${Math.round(delay / 60_000)} min`;
      if (this.#failures === 1) {
        log.warn(message);
      } else {
        log.debug(message);
      }
      this.#schedule(delay);
    }
  }

  /** Dit combien d'appareils Daikin renvoie, à la première lecture puis à chaque changement. */
  #reportCount(count: number): void {
    if (count === this.#lastCount) {
      return;
    }
    this.#lastCount = count;
    const { log, auth, pollMs } = this.options;
    if (count > 0) {
      log.info(`Daikin a renvoyé ${count} appareil(s)`);
      return;
    }
    log.warn("Daikin n'a renvoyé aucun appareil pour ce compte. Cause fréquente : Apple, Google et e-mail/mot de passe donnent "
      + 'des comptes Daikin différents, même avec la même adresse. Supprime tokens.json (voir README), redémarre et reconnecte-toi en navigation '
      + `privée, avec la même méthode que dans l'app Onecta. Droits accordés : ${auth.scope ?? 'non précisés'}. Nouvelle lecture dans ${Math.round(pollMs / 60_000)} min ou au redémarrage`);
  }

  #merge(fresh: GatewayDevice[]): void {
    for (const old of this.devices) {
      if (fresh.some((d) => d.id === old.id)) {
        this.#missing.delete(old.id);
        continue;
      }
      if (!this.#missing.has(old.id)) {
        this.#missing.add(old.id);
        this.options.log.warn(`L'appareil ${old.id} a disparu de la réponse Daikin, son accessoire est conservé`);
      }
    }
    this.devices = [...fresh, ...this.devices.filter((d) => this.#missing.has(d.id))];

    const now = Date.now();
    for (const [key, write] of this.#recent) {
      if (write.until <= now) {
        this.#recent.delete(key);
      } else {
        setValue(this.devices, write.target, write.value);
      }
    }
    for (const write of this.#pending.values()) {
      write.previous = getValue(this.devices, write.target);
      setValue(this.devices, write.target, write.value);
    }
  }

  #inReserve(): boolean {
    const remaining = this.options.client.quota.remainingDay;
    const low = remaining !== undefined && remaining <= QUOTA_RESERVE;
    if (low && !this.#lowQuota) {
      this.options.log.warn(`Plus que ${remaining} appels Daikin pour aujourd'hui : lectures espacées, le reste est gardé pour les commandes`);
    }
    this.#lowQuota = low;
    return low;
  }

  async #saveCache(devices = this.devices.filter((d) => !this.#missing.has(d.id))): Promise<void> {
    const cache: Cache = { fetchedAt: this.#fetchedAt, blockedUntil: this.options.client.blockedUntil, devices };
    await this.options.storage.writeJson(CACHE_FILE, cache)
      .catch((err: unknown) => this.options.log.warn(`Cache non enregistré : ${errorMessage(err)}`));
  }

  #notify(): void {
    try {
      this.options.onUpdate();
    } catch (err) {
      this.options.log.error(`Mise à jour des accessoires en échec : ${errorMessage(err)}`);
    }
  }
}

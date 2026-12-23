import type { Log } from '../log.js';
import type { Auth } from './auth.js';
import { ApiError, RateLimitedError } from './errors.js';
import { parseDevices, type GatewayDevice, type Target, type Value } from './model.js';

const TIMEOUT_MS = 20_000;
const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_BLOCK_MS = 15 * 60_000;

export interface Quota {
  limitDay?: number;
  remainingDay?: number;
}

/** Appels à l'API ONECTA, un à la fois, en respectant les blocages demandés par Daikin. */
export class OnectaClient {
  readonly quota: Quota = {};
  /** Heure (ms epoch) avant laquelle aucun appel ne part. */
  blockedUntil = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly apiUrl: string,
    private readonly auth: Auth,
    private readonly log: Log,
  ) {}

  async getDevices(): Promise<GatewayDevice[]> {
    return parseDevices(await this.#enqueue('GET', '/gateway-devices'),
      (entry) => this.log.warn(`Appareil Daikin ignoré, format inconnu (champs : ${entry})`));
  }

  async patch(target: Target, value: Value): Promise<void> {
    const url = `/gateway-devices/${encodeURIComponent(target.deviceId)}`
      + `/management-points/${encodeURIComponent(target.embeddedId)}`
      + `/characteristics/${encodeURIComponent(target.characteristic)}`;
    await this.#enqueue('PATCH', url, target.path ? { value, path: target.path } : { value });
  }

  #enqueue(method: string, path: string, body?: unknown): Promise<unknown> {
    const job = this.#queue.then(() => this.#send(method, path, body));
    this.#queue = job.catch(() => undefined);
    return job;
  }

  async #send(method: string, path: string, body?: unknown): Promise<unknown> {
    if (this.blockedUntil > Date.now()) {
      throw new RateLimitedError(this.blockedUntil);
    }
    let token = await this.auth.accessToken();
    let response = await this.#fetch(method, path, token, body);
    if (response.status === 401) {
      await response.body?.cancel();
      token = await this.auth.accessToken(token);
      response = await this.#fetch(method, path, token, body);
    }
    const text = await response.text();
    if (response.status === 429) {
      this.blockedUntil = Date.now() + retryAfterMs(response.headers.get('retry-after'));
      throw new RateLimitedError(this.blockedUntil);
    }
    if (!response.ok) {
      throw new ApiError(response.status, text);
    }
    return text && method === 'GET' ? JSON.parse(text) : undefined;
  }

  async #fetch(method: string, path: string, token: string, body?: unknown): Promise<Response> {
    const response = await fetch(this.apiUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    this.quota.limitDay = intHeader(response, 'x-ratelimit-limit-day') ?? this.quota.limitDay;
    this.quota.remainingDay = intHeader(response, 'x-ratelimit-remaining-day') ?? this.quota.remainingDay;
    this.log.debug(`${method} ${path} → ${response.status} (quota restant : ${this.quota.remainingDay ?? '?'}/${this.quota.limitDay ?? '?'})`);
    return response;
  }
}

function intHeader(response: Response, name: string): number | undefined {
  const value = Number.parseInt(response.headers.get(name) ?? '', 10);
  return Number.isNaN(value) ? undefined : value;
}

/** Retry-After en secondes ou en date HTTP, borné à 24 h. */
function retryAfterMs(header: string | null): number {
  const seconds = Number(header);
  const ms = header === null ? NaN : Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, DAY_MS) : DEFAULT_BLOCK_MS;
}

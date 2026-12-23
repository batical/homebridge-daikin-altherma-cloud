import { randomBytes } from 'node:crypto';
import type { Log } from '../log.js';
import { OAUTH_SCOPE } from '../settings.js';
import type { Storage } from '../storage.js';
import { ApiError, AuthRequiredError } from './errors.js';

const TOKENS_FILE = 'tokens.json';
const PENDING_FILE = 'pending-auth.json';
const EXPIRY_MARGIN_MS = 60_000;
const TIMEOUT_MS = 20_000;

interface Tokens {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  /** Droits réellement accordés, s'ils sont indiqués. */
  scope?: string;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

export interface AuthOptions {
  idpUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  storage: Storage;
  log: Log;
}

/** Connexion OAuth à Daikin, avec jetons conservés sur disque. */
export class Auth {
  #tokens?: Tokens;
  #state?: string;
  #refreshing?: Promise<string>;

  constructor(private readonly options: AuthOptions) {}

  async load(): Promise<void> {
    const { storage, clientId } = this.options;
    const saved = await storage.readJson<Tokens>(TOKENS_FILE);
    // Des jetons émis pour une autre app Daikin seraient refusés de toute façon.
    if (saved?.refreshToken && saved.clientId === clientId) {
      this.#tokens = saved;
    }
    this.#state = (await storage.readJson<{ state?: string }>(PENDING_FILE))?.state;
  }

  get scope(): string | undefined {
    return this.#tokens?.scope;
  }

  get authorized(): boolean {
    return this.#tokens !== undefined;
  }

  /**
   * Adresse à ouvrir pour se connecter. Le `state` est conservé sur disque : l'adresse de retour
   * peut ainsi être collée dans la configuration, ce qui impose un redémarrage.
   */
  async authorizationUrl(): Promise<string> {
    if (!this.#state) {
      this.#state = randomBytes(24).toString('hex');
      await this.options.storage.writeJson(PENDING_FILE, { state: this.#state });
    }
    const url = new URL(`${this.options.idpUrl}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.options.clientId,
      redirect_uri: this.options.redirectUri,
      scope: OAUTH_SCOPE,
      state: this.#state,
    }).toString();
    return url.toString();
  }

  /** Termine la connexion à partir des paramètres reçus sur l'adresse de retour. */
  async completeFromCallback(params: URLSearchParams): Promise<void> {
    if (!this.#state || params.get('state') !== this.#state) {
      throw new Error("ce retour ne correspond pas à la demande de connexion en cours, repars de l'adresse affichée dans le journal");
    }
    const error = params.get('error');
    if (error) {
      throw new Error(`Daikin a refusé la connexion : ${params.get('error_description') ?? error}`);
    }
    const code = params.get('code');
    if (!code) {
      throw new Error("l'adresse de retour ne contient pas de code");
    }
    await this.#request({ grant_type: 'authorization_code', code, redirect_uri: this.options.redirectUri });
    this.#state = undefined;
    await this.options.storage.remove(PENDING_FILE);
  }

  /** Jeton d'accès valide, renouvelé si besoin. `rejected` est un jeton que l'API vient de refuser. */
  async accessToken(rejected?: string): Promise<string> {
    const tokens = this.#tokens;
    if (!tokens) {
      throw new AuthRequiredError('connexion au compte Daikin nécessaire');
    }
    if (tokens.accessToken !== rejected && tokens.expiresAt - EXPIRY_MARGIN_MS > Date.now()) {
      return tokens.accessToken;
    }
    // Un seul renouvellement à la fois : le refresh token peut être à usage unique.
    this.#refreshing ??= this.#refresh(tokens.refreshToken).finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  async #refresh(refreshToken: string): Promise<string> {
    try {
      return await this.#request({ grant_type: 'refresh_token', refresh_token: refreshToken });
    } catch (err) {
      // Seul un « invalid_grant » condamne le jeton. Une panne ou un mauvais secret ne doivent pas l'effacer.
      if (err instanceof ApiError && err.message.includes('invalid_grant')) {
        this.#tokens = undefined;
        await this.options.storage.remove(TOKENS_FILE);
        throw new AuthRequiredError('Daikin a révoqué la connexion, il faut se reconnecter');
      }
      throw err;
    }
  }

  async #request(params: Record<string, string>): Promise<string> {
    const { idpUrl, clientId, clientSecret, storage, log } = this.options;
    const response = await fetch(`${idpUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ ...params, client_id: clientId, client_secret: clientSecret }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new ApiError(response.status, text);
    }
    const body = JSON.parse(text) as TokenResponse;
    const refreshToken = body.refresh_token ?? this.#tokens?.refreshToken;
    if (typeof body.access_token !== 'string' || typeof refreshToken !== 'string') {
      throw new Error('réponse de connexion Daikin incomplète');
    }
    const lifetime = Number(body.expires_in);
    const scope = typeof body.scope === 'string' ? body.scope : this.#tokens?.scope;
    this.#tokens = {
      clientId,
      accessToken: body.access_token,
      refreshToken,
      expiresAt: Date.now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 3600) * 1000,
      scope,
    };
    try {
      await storage.writeJson(TOKENS_FILE, this.#tokens);
    } catch (err) {
      log.error(`Impossible d'enregistrer les jetons Daikin dans ${storage.dir} : ${String(err)}. Il faudra se reconnecter au prochain redémarrage.`);
    }
    return this.#tokens.accessToken;
  }
}

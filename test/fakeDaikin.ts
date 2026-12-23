import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedPatch {
  url: string;
  body: { value: unknown; path?: string };
}

/** Imite le serveur de connexion et l'API ONECTA, y compris quotas, pannes et jetons à usage unique. */
export class FakeDaikin {
  devices: any[];
  patches: RecordedPatch[] = [];
  gets = 0;
  tokenRequests: URLSearchParams[] = [];
  remainingDay = 200;
  /** Réponses forcées pour les prochains appels API. */
  nextResponses: { status: number; headers?: Record<string, string>; body?: string }[] = [];
  tokenError?: { status: number; body: string };
  /** Tant que c'est vrai, les lectures renvoient l'état d'avant les commandes (cloud en retard). */
  staleReads = false;
  validAccess = 'access-0';
  validRefresh = 'refresh-0';
  #stale: string;
  #count = 0;
  #server: Server;

  constructor(devices: unknown) {
    this.devices = structuredClone(devices) as any[];
    this.#stale = JSON.stringify(devices);
    this.#server = createServer((req, res) => void this.#handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  get idpUrl(): string {
    return `${this.url}/v1/oidc`;
  }

  get apiUrl(): string {
    return `${this.url}/v1`;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
    }
    const send = (status: number, body: unknown = '', headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    if (req.url === '/v1/oidc/token') {
      const params = new URLSearchParams(raw);
      this.tokenRequests.push(params);
      if (this.tokenError) {
        return send(this.tokenError.status, this.tokenError.body);
      }
      const ok = params.get('grant_type') === 'authorization_code'
        ? params.get('code') === 'good-code'
        : params.get('refresh_token') === this.validRefresh;
      if (!ok) {
        return send(400, { error: 'invalid_grant' });
      }
      this.#count++;
      this.validAccess = `access-${this.#count}`;
      this.validRefresh = `refresh-${this.#count}`;
      return send(200, { access_token: this.validAccess, refresh_token: this.validRefresh, expires_in: 3600 });
    }

    this.remainingDay--;
    const quota = { 'X-RateLimit-Limit-day': '200', 'X-RateLimit-Remaining-day': String(this.remainingDay) };
    const forced = this.nextResponses.shift();
    if (forced) {
      return send(forced.status, forced.body ?? '', { ...quota, ...forced.headers });
    }
    if (req.headers.authorization !== `Bearer ${this.validAccess}`) {
      return send(401, '', quota);
    }
    if (req.method === 'GET' && req.url === '/v1/gateway-devices') {
      this.gets++;
      return send(200, this.staleReads ? this.#stale : this.devices, quota);
    }
    if (req.method === 'PATCH') {
      const body = JSON.parse(raw) as RecordedPatch['body'];
      this.patches.push({ url: req.url!, body });
      const [, , , deviceId, , embeddedId, , name] = req.url!.split('/').map(decodeURIComponent);
      let node = this.devices.find((d) => d.id === deviceId)
        ?.managementPoints.find((p: any) => p.embeddedId === embeddedId && p.managementPointType !== 'gateway')?.[name!];
      if (body.path) {
        node = body.path.split('/').filter(Boolean).reduce((n: any, k) => n?.[k], node?.value);
      }
      if (!node?.settable) {
        return send(400, { message: 'not settable' }, quota);
      }
      node.value = body.value;
      return send(204, '', quota);
    }
    return send(404, '', quota);
  }
}

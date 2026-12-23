import { createServer, type Server } from 'node:https';
import { isIP } from 'node:net';
import { generate } from 'selfsigned';
import type { Storage } from '../storage.js';

const CERT_FILE = 'callback-cert.json';

interface Certificate {
  host: string;
  key: string;
  cert: string;
  expiresAt: number;
}

export interface CallbackServerOptions {
  redirectUri: URL;
  port: number;
  storage: Storage;
  authorizationUrl: () => Promise<string>;
  onCallback: (params: URLSearchParams) => Promise<void>;
}

/**
 * Petit serveur HTTPS qui reçoit le retour de la page de connexion Daikin.
 * Il n'est ouvert que le temps de la connexion, et quelques minutes de plus pour supporter un rechargement.
 */
export async function startCallbackServer(options: CallbackServerOptions): Promise<Server> {
  let connected = false;
  const { key, cert } = await certificate(options.redirectUri.hostname, options.storage);

  const server = createServer({ key, cert }, (req, res) => {
    void (async () => {
      const params = new URL(req.url ?? '/', options.redirectUri).searchParams;
      if (req.method !== 'GET' || req.url === '/favicon.ico') {
        res.writeHead(404).end();
        return;
      }
      // Page rechargée ou appelée deux fois par le navigateur : le code a déjà servi, mais tout va bien.
      if (connected) {
        success(res);
        return;
      }
      if (!params.has('code') && !params.has('error')) {
        res.writeHead(302, { Location: await options.authorizationUrl() }).end();
        return;
      }
      await options.onCallback(params);
      connected = true;
      success(res);
    })().catch((err: unknown) => {
      page(res, 400, 'Connexion échouée', err instanceof Error ? err.message : String(err));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, () => {
      server.off('error', reject);
      server.on('error', () => undefined);
      resolve();
    });
  });
  return server;
}

function success(res: import('node:http').ServerResponse): void {
  page(res, 200, 'Connexion réussie', 'Le plugin est connecté à ton compte Daikin. Tu peux fermer cette page.');
}

function page(res: import('node:http').ServerResponse, status: number, title: string, message: string): void {
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
  res.end(`<!doctype html><html lang="fr"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title>`
    + `<body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${escape(title)}</h1><p>${escape(message)}</p></body></html>`);
}

async function certificate(host: string, storage: Storage): Promise<Certificate> {
  const saved = await storage.readJson<Certificate>(CERT_FILE);
  if (saved?.key && saved.host === host && saved.expiresAt > Date.now()) {
    return saved;
  }
  const notAfterDate = new Date(Date.now() + 825 * 24 * 60 * 60_000);
  const bareHost = host.replace(/^\[|\]$/g, '');
  const pems = await generate([{ name: 'commonName', value: bareHost }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate,
    extensions: [
      { name: 'subjectAltName', altNames: [isIP(bareHost) ? { type: 7, ip: bareHost } : { type: 2, value: bareHost }] },
    ],
  });
  const created = { host, key: pems.private, cert: pems.cert, expiresAt: notAfterDate.getTime() };
  await storage.writeJson(CERT_FILE, created);
  return created;
}

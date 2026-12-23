import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Auth } from '../src/api/auth.js';
import { AuthRequiredError } from '../src/api/errors.js';
import { Storage } from '../src/storage.js';
import { FakeDaikin } from './fakeDaikin.js';
import { fakeLog, tempDir } from './helpers.js';

let daikin: FakeDaikin;
let dir: string;

beforeEach(async () => {
  dir = await tempDir();
  daikin = new FakeDaikin([]);
  await daikin.start();
});
afterEach(() => daikin.stop());

async function newAuth(clientId = 'client'): Promise<Auth> {
  const auth = new Auth({
    idpUrl: daikin.idpUrl, clientId, clientSecret: 'secret', redirectUri: 'https://nas:8582',
    storage: new Storage(dir), log: fakeLog(),
  });
  await auth.load();
  return auth;
}

async function connected(): Promise<Auth> {
  const auth = await newAuth();
  const state = new URL(await auth.authorizationUrl()).searchParams.get('state')!;
  await auth.completeFromCallback(new URLSearchParams({ code: 'good-code', state }));
  return auth;
}

test("l'adresse de connexion demande un refresh token et l'URI exacte du portail", async () => {
  const params = new URL(await (await newAuth()).authorizationUrl()).searchParams;
  expect(params.get('scope')).toContain('offline_access');
  expect(params.get('redirect_uri')).toBe('https://nas:8582');
});

test('les jetons survivent au redémarrage, dans un fichier privé', async () => {
  await connected();
  const restarted = await newAuth();
  expect(restarted.authorized).toBe(true);
  expect(await restarted.accessToken()).toBe('access-1');
  expect((await stat(join(dir, 'tokens.json'))).mode & 0o777).toBe(0o600);
});

test("la connexion peut se finir après un redémarrage (adresse de retour collée)", async () => {
  const state = new URL(await (await newAuth()).authorizationUrl()).searchParams.get('state')!;
  const restarted = await newAuth();
  await restarted.completeFromCallback(new URLSearchParams({ code: 'good-code', state }));
  expect(restarted.authorized).toBe(true);
});

test('un retour avec un mauvais state est refusé', async () => {
  const auth = await newAuth();
  await auth.authorizationUrl();
  await expect(auth.completeFromCallback(new URLSearchParams({ code: 'good-code', state: 'x' }))).rejects.toThrow();
  expect(daikin.tokenRequests).toHaveLength(0);
});

test('des demandes simultanées ne consomment le refresh token qu\'une fois, et le nouveau est sauvegardé', async () => {
  const auth = await connected();
  const tokens = await Promise.all([1, 2, 3].map(() => auth.accessToken('access-1')));
  expect(new Set(tokens)).toEqual(new Set(['access-2']));
  expect(daikin.tokenRequests).toHaveLength(2);
  expect(await (await newAuth()).accessToken('access-2')).toBe('access-3');
});

test('une panne du serveur de connexion ne fait pas perdre les jetons', async () => {
  const auth = await connected();
  daikin.tokenError = { status: 503, body: 'down' };
  await expect(auth.accessToken('access-1')).rejects.toThrow('503');
  daikin.tokenError = undefined;
  expect(await auth.accessToken('access-1')).toBe('access-2');
});

test('un jeton révoqué demande une reconnexion', async () => {
  const auth = await connected();
  daikin.validRefresh = 'autre';
  await expect(auth.accessToken('access-1')).rejects.toBeInstanceOf(AuthRequiredError);
  expect(auth.authorized).toBe(false);
  expect((await newAuth()).authorized).toBe(false);
});

test("les jetons d'une autre app Daikin sont ignorés", async () => {
  await connected();
  expect((await newAuth('autre-client')).authorized).toBe(false);
});

import { afterEach, beforeEach, expect, test } from 'vitest';
import { Auth } from '../src/api/auth.js';
import { OnectaClient } from '../src/api/client.js';
import { RateLimitedError } from '../src/api/errors.js';
import { getValue, type Target } from '../src/api/model.js';
import { Cloud, type CloudTimings } from '../src/cloud.js';
import { Storage } from '../src/storage.js';
import { FakeDaikin } from './fakeDaikin.js';
import { fakeLog, fixture, tempDir, until } from './helpers.js';

let daikin: FakeDaikin;
let storage: Storage;
let log: ReturnType<typeof fakeLog>;
let clouds: Cloud[];
let deviceId: string;

beforeEach(async () => {
  const devices = await fixture('altherma-room');
  deviceId = devices[0].id;
  daikin = new FakeDaikin(devices);
  await daikin.start();
  storage = new Storage(await tempDir());
  await storage.writeJson('tokens.json', {
    clientId: 'c', accessToken: 'access-0', refreshToken: 'refresh-0', expiresAt: Date.now() + 3_600_000,
  });
  log = fakeLog();
  clouds = [];
});
afterEach(async () => {
  clouds.forEach((c) => c.stop());
  await daikin.stop();
});

async function newCloud(timings: Partial<CloudTimings> = {}, pollMs = 900_000) {
  const auth = new Auth({ idpUrl: daikin.idpUrl, clientId: 'c', clientSecret: 's', redirectUri: 'https://nas', storage, log });
  await auth.load();
  const client = new OnectaClient(daikin.apiUrl, auth, log);
  const cloud = new Cloud({
    client, auth, storage, log, pollMs, onUpdate: () => undefined, onAuthRequired: () => log.warn('auth requise'),
    timings: { debounceMs: 30, settleMs: 60_000, retryMs: [20, 20], ...timings },
  });
  clouds.push(cloud);
  await cloud.restore();
  return { cloud, client };
}

async function ready(timings?: Partial<CloudTimings>, pollMs?: number) {
  const result = await newCloud(timings, pollMs);
  result.cloud.start();
  await until(() => result.cloud.devices.length > 0);
  return result;
}

const room = (): Target => ({
  deviceId, embeddedId: 'climateControlMainZone', characteristic: 'temperatureControl',
  path: '/operationModes/heating/setpoints/roomTemperature',
});
const power = (): Target => ({ deviceId, embeddedId: 'climateControlMainZone', characteristic: 'onOffMode' });

test('un curseur glissé donne un seul appel, avec la dernière valeur', async () => {
  const { cloud } = await ready();
  for (const value of [20, 20.5, 21]) {
    cloud.write(room(), value);
  }
  await until(() => daikin.patches.length > 0);
  await new Promise((r) => setTimeout(r, 80));
  expect(daikin.patches).toEqual([{
    url: `/v1/gateway-devices/${deviceId}/management-points/climateControlMainZone/characteristics/temperatureControl`,
    body: { value: 21, path: '/operationModes/heating/setpoints/roomTemperature' },
  }]);
});

test("une commande qui ne change rien n'use pas le quota", async () => {
  const { cloud } = await ready();
  cloud.write(power(), 'on');
  await new Promise((r) => setTimeout(r, 100));
  expect(daikin.patches).toHaveLength(0);
});

test('une commande passagèrement en échec est renvoyée', async () => {
  const { cloud } = await ready();
  daikin.nextResponses.push({ status: 503 });
  cloud.write(room(), 19);
  await until(() => daikin.patches.length === 1);
  expect(getValue(cloud.devices, room())).toBe(19);
});

test('une commande refusée est annulée, la valeur réelle revient', async () => {
  const { cloud } = await ready();
  daikin.nextResponses.push({ status: 422, body: 'non' });
  cloud.write(room(), 19);
  expect(getValue(cloud.devices, room())).toBe(19);
  await until(() => getValue(cloud.devices, room()) === 22);
  expect(log.lines.join('\n')).toContain('Commande abandonnée');
});

test("une lecture en retard n'écrase pas une commande récente", async () => {
  const { cloud } = await ready({}, 100);
  daikin.staleReads = true;
  cloud.write(room(), 19);
  await until(() => daikin.patches.length === 1);
  // stop() puis start() force une lecture sans attendre settleMs.
  const reads = daikin.gets;
  await new Promise((r) => setTimeout(r, 120));
  cloud.start();
  await until(() => daikin.gets > reads);
  await new Promise((r) => setTimeout(r, 30));
  expect(getValue(cloud.devices, room())).toBe(19);
});

test('429 : plus aucun appel avant Retry-After, même après un redémarrage', async () => {
  const { cloud } = await ready();
  daikin.nextResponses.push({ status: 429, headers: { 'Retry-After': '3600' } });
  cloud.write(room(), 19);
  await until(() => getValue(cloud.devices, room()) === 22);
  expect(() => cloud.write(room(), 18)).toThrow(RateLimitedError);
  const before = daikin.remainingDay;

  cloud.stop();
  await storage.writeJson('devices-cache.json', {
    ...(await storage.readJson<object>('devices-cache.json')), fetchedAt: 0, blockedUntil: Date.now() + 3_600_000,
  });
  const { cloud: restarted } = await newCloud();
  restarted.start();
  await new Promise((r) => setTimeout(r, 100));
  expect(daikin.remainingDay).toBe(before);
});

test('429 court (quota par minute) : la commande attend puis part', async () => {
  const { cloud } = await ready();
  daikin.nextResponses.push({ status: 429, headers: { 'Retry-After': '1' } });
  cloud.write(room(), 19);
  await until(() => daikin.patches.length === 1);
});

test("un redémarrage rapproché reprend l'état en cache sans appeler Daikin", async () => {
  const { cloud } = await ready();
  await until(() => storage.readJson('devices-cache.json'));
  cloud.stop();
  const { cloud: restarted } = await newCloud();
  restarted.start();
  await new Promise((r) => setTimeout(r, 80));
  expect(restarted.devices).toHaveLength(1);
  expect(daikin.gets).toBe(1);
});

test("panne ou réponse vide : les appareils connus restent", async () => {
  const { cloud } = await ready({}, 40);
  daikin.devices = [];
  await until(() => log.lines.some((l) => l.includes('disparu')));
  expect(cloud.devices).toHaveLength(1);
  daikin.nextResponses.push({ status: 500 }, { status: 200, body: '<html>maintenance</html>' }, { status: 200, body: '{}' });
  await until(() => daikin.nextResponses.length === 0);
  await until(() => log.lines.some((l) => l.includes('rétablie')));
  expect(cloud.devices).toHaveLength(1);
});

test("un jeton d'accès expiré est renouvelé puis l'appel rejoué", async () => {
  daikin.validAccess = 'périmé côté serveur';
  const { cloud } = await ready();
  expect(cloud.devices).toHaveLength(1);
  expect(daikin.tokenRequests).toHaveLength(1);
});

test('près de la fin du quota, les lectures ralentissent et les commandes passent', async () => {
  daikin.remainingDay = 21;
  const { cloud } = await ready({}, 40);
  await new Promise((r) => setTimeout(r, 150));
  expect(daikin.gets).toBe(1);
  cloud.write(room(), 19);
  await until(() => daikin.patches.length === 1);
});

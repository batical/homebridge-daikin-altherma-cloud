// Lance un vrai Homebridge avec le plugin et un faux serveur Daikin : connexion, lecture, commande, redémarrage.
// HOMEBRIDGE_BIN teste une autre version de Homebridge, PLUGIN_DIR un plugin installé ailleurs, E2E_PORT évite les conflits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FakeDaikin } from '../test/fakeDaikin.ts';

const root = resolve(import.meta.dirname, '..');
const bin = process.env.HOMEBRIDGE_BIN ?? join(root, 'node_modules/homebridge/bin/homebridge.js');
const pluginDir = process.env.PLUGIN_DIR ?? root;
const hapPort = Number(process.env.E2E_PORT ?? 51899);
const callbackPort = hapPort - 1;
const PIN = '031-45-154';

const dir = await mkdtemp(join(tmpdir(), 'altherma-e2e-'));
const plugins = join(dir, 'plugins');
await mkdir(plugins);
await symlink(pluginDir, join(plugins, 'homebridge-daikin-altherma-cloud'));
await writeFile(join(dir, 'config.json'), JSON.stringify({
  bridge: { name: 'E2E', username: '0E:22:3D:E3:CE:99', port: hapPort, pin: PIN, bind: ['127.0.0.1'] },
  platforms: [{ platform: 'DaikinAlthermaCloud', clientId: 'c', clientSecret: 's', redirectUri: `https://127.0.0.1:${callbackPort}` }],
}));

const daikin = new FakeDaikin(JSON.parse(await readFile(join(root, 'test/fixtures/altherma-room.json'), 'utf8')));
await daikin.start();
const daikinEnv = { DAIKIN_IDP_URL: daikin.idpUrl, DAIKIN_API_URL: daikin.apiUrl };
let child;

function launch() {
  // -I : accès non chiffré aux accessoires, pour pouvoir les lire et les commander depuis ce script.
  child = spawn(process.execPath, [bin, '-I', '-Q', '-U', dir, '-P', plugins, '--strict-plugin-resolution'], {
    env: { ...process.env, ...daikinEnv, FORCE_COLOR: '0' },
  });
  const state = { output: '' };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (d) => { state.output += d; });
  }
  return state;
}

async function until(what, check) {
  for (let i = 0; i < 300; i++) {
    const result = await Promise.resolve().then(check).catch(() => false);
    if (result) {
      return result;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`délai dépassé : ${what}`);
}

async function stop() {
  const exited = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  await exited;
}

const get = (url) => new Promise((ok, ko) => {
  request(url, { rejectUnauthorized: false }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; }).on('end', () => ok({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', ko).end();
});

const hap = async (path, init) => {
  const res = await fetch(`http://127.0.0.1:${hapPort}${path}`, {
    ...init, headers: { Authorization: PIN, 'Content-Type': 'application/hap+json' },
  });
  const text = await res.text();
  return text ? JSON.parse(text) : undefined;
};

/** { nom de l'accessoire: { type court: caractéristique } } pour le service thermostat. */
async function thermostats() {
  const { accessories } = await hap('/accessories');
  const result = {};
  for (const a of accessories) {
    const service = a.services.find((s) => /^(0000)?4A(-|$)/.test(s.type));
    if (service) {
      const name = service.characteristics.find((c) => /^(0*)23(-|$)/.test(c.type)).value;
      result[name] = Object.fromEntries(service.characteristics.map((c) => [c.type.split('-')[0].replace(/^0+/, ''), { ...c, aid: a.aid }]));
    }
  }
  return result;
}

let run = launch();
try {
  await until("demande de connexion", () => run.output.includes('/authorize?'));
  const redirect = await get(`https://127.0.0.1:${callbackPort}/`);
  assert.equal(redirect.status, 302);
  const state = new URL(redirect.headers.location).searchParams.get('state');
  assert.equal((await get(`https://127.0.0.1:${callbackPort}/?code=good-code&state=faux`)).status, 400);
  const done = await get(`https://127.0.0.1:${callbackPort}/?code=good-code&state=${state}`);
  assert.equal(done.status, 200);
  assert.match(done.body, /Connexion réussie/);
  assert.equal((await get(`https://127.0.0.1:${callbackPort}/?code=good-code&state=${state}`)).status, 200, 'page rechargée');
  console.log('ok - connexion OAuth par la page de retour, même rechargée');

  const found = await until('accessoires', async () => {
    const t = await thermostats();
    return t['Chauffage'] && t['Eau chaude'] && t;
  });
  assert.equal(found['Chauffage']['35'].value, 22);
  assert.equal(found['Eau chaude']['11'].value, 48);
  console.log('ok - chauffage et eau chaude visibles dans HomeKit');

  const target = found['Eau chaude']['35'];
  await hap('/characteristics', { method: 'PUT', body: JSON.stringify({ characteristics: [{ aid: target.aid, iid: target.iid, value: 55 }] }) });
  await until('commande', () => daikin.patches.length === 1);
  assert.deepEqual(daikin.patches[0].body, { value: 55, path: '/operationModes/heating/setpoints/domesticHotWaterTemperature' });
  await until('commande journalisée', () => run.output.includes('Commande envoyée'));
  console.log('ok - commande HomeKit transmise à Daikin');

  await stop();
  const firstOutput = run.output;
  const tokenCalls = daikin.tokenRequests.length;
  await daikin.stop(); // panne complète du cloud
  run = launch();
  const restored = await until('accessoires après redémarrage', async () => {
    const t = await thermostats();
    return t['Eau chaude'] && t;
  });
  assert.equal(restored['Eau chaude']['35'].value, 55);
  assert.ok(!run.output.includes('/authorize?'), 'une reconnexion a été demandée');
  assert.equal(daikin.tokenRequests.length, tokenCalls);
  console.log('ok - redémarrage pendant une panne : session et accessoires conservés');

  for (const output of [firstOutput, run.output]) {
    assert.doesNotMatch(output, /illegal value|characteristicWarning|This plugin generated a warning|TypeError|UnhandledPromise/);
  }
  console.log('ok - aucun avertissement HAP dans le journal');
} catch (err) {
  console.error(run.output);
  throw err;
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    await stop();
  }
  await daikin.stop().catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
}

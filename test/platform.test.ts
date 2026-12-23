import { join } from 'node:path';
import { Characteristic, Service, type Accessory } from '@homebridge/hap-nodejs';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { AlthermaPlatform } from '../src/platform.js';
import { Storage } from '../src/storage.js';
import { FakeDaikin } from './fakeDaikin.js';
import { fakeApi, fakeLog, fixture, tempDir, until } from './helpers.js';

const { TargetHeatingCoolingState: Target, CurrentHeatingCoolingState: Current } = Characteristic;
const BASE = { platform: 'DaikinAlthermaCloud', clientId: 'c', clientSecret: 's', redirectUri: 'https://127.0.0.1:0' };

let daikin: FakeDaikin | undefined;
let stop: (() => void)[] = [];
let dir: string;

beforeEach(async () => {
  dir = await tempDir();
  await new Storage(join(dir, 'daikin-altherma-cloud')).writeJson('tokens.json', {
    clientId: 'c', accessToken: 'access-0', refreshToken: 'refresh-0', expiresAt: Date.now() + 3_600_000,
  });
});
afterEach(async () => {
  stop.forEach((f) => f());
  stop = [];
  await daikin?.stop();
  daikin = undefined;
});

async function launch(devices: unknown, config: Record<string, unknown> = {}, cached: Accessory[] = []) {
  if (!daikin) {
    daikin = new FakeDaikin(devices);
    await daikin.start();
  }
  process.env['DAIKIN_IDP_URL'] = daikin.idpUrl;
  process.env['DAIKIN_API_URL'] = daikin.apiUrl;
  const log = fakeLog();
  const { api, events, registered, unregistered } = fakeApi(dir);
  const platform = new AlthermaPlatform(log as any, { ...BASE, ...config } as any, api);
  cached.forEach((a) => platform.configureAccessory(a as any));
  events.emit('didFinishLaunching');
  stop.push(() => events.emit('shutdown'));
  const get = (name: string): Accessory => registered.find((a) => a.displayName === name);
  return { log, registered, unregistered, get };
}

const thermostat = (a: Accessory) => a.getService(Service.Thermostat)!;
const read = (s: Service, c: any) => s.getCharacteristic(c)!.value;
const send = (s: Service, c: any, value: number | boolean) => s.getCharacteristic(c)!.handleSetRequest(value);

test('Altherma régulée sur la température ambiante', async () => {
  const { get, registered } = await launch(await fixture('altherma-room'));
  await until(() => registered.length === 5);

  const heating = thermostat(get('Chauffage'));
  expect(read(heating, Characteristic.CurrentTemperature)).toBeCloseTo(22.4);
  expect(read(heating, Characteristic.TargetTemperature)).toBe(22);
  expect(heating.getCharacteristic(Characteristic.TargetTemperature).props).toMatchObject({ minValue: 12, maxValue: 30, minStep: 0.5 });
  expect(heating.getCharacteristic(Target).props.validValues).toEqual([Target.OFF, Target.HEAT]);
  expect(read(heating, Target)).toBe(Target.HEAT);
  expect(read(heating, Current)).toBe(Current.OFF); // 22,4 °C pour 22 °C demandés

  const tank = get('Eau chaude');
  expect(read(thermostat(tank), Characteristic.CurrentTemperature)).toBe(48);
  expect(thermostat(tank).getCharacteristic(Characteristic.TargetTemperature).props.maxValue).toBe(60);
  expect(read(tank.getService(Service.Switch)!, Characteristic.On)).toBe(false);

  const outdoor = get('Température extérieure').getService(Service.TemperatureSensor)!;
  expect(read(outdoor, Characteristic.CurrentTemperature)).toBe(4);
  const sensor = (name: string) => read(get(name).getService(Service.TemperatureSensor)!, Characteristic.CurrentTemperature);
  expect(sensor('Température ballon')).toBe(48);
  expect(sensor('Température eau chauffage')).toBe(35);
  expect(daikin!.gets).toBe(1);
});

test("commandes de l'eau chaude", async () => {
  const { get, registered } = await launch(await fixture('altherma-room'));
  await until(() => registered.length === 5);
  const tank = get('Eau chaude');
  await send(thermostat(tank), Characteristic.TargetTemperature, 52);
  await send(tank.getService(Service.Switch)!, Characteristic.On, true);
  await send(thermostat(tank), Target, Target.OFF);
  await until(() => daikin!.patches.length === 3);
  expect(daikin!.patches.map((p) => [p.url.split('/').at(-1), p.body])).toEqual([
    ['temperatureControl', { value: 52, path: '/operationModes/heating/setpoints/domesticHotWaterTemperature' }],
    ['powerfulMode', { value: 'on' }],
    ['onOffMode', { value: 'off' }],
  ]);
});

test("Altherma régulée sur l'eau : on pilote le décalage", async () => {
  const { get, registered } = await launch(await fixture('altherma-offset'));
  await until(() => registered.length === 5);
  const heating = thermostat(get('Chauffage'));
  expect(heating.getCharacteristic(Characteristic.TargetTemperature).props).toMatchObject({ minValue: -10, maxValue: 10, minStep: 1 });
  expect(read(heating, Characteristic.TargetTemperature)).toBe(0);
  expect(read(heating, Characteristic.CurrentTemperature)).toBe(33);
  expect(read(heating, Target)).toBe(Target.OFF);

  // Une scène règle consigne et mode ensemble : la consigne doit viser le nouveau mode.
  await Promise.all([
    send(heating, Characteristic.TargetTemperature, -3),
    send(heating, Target, Target.COOL),
  ]);
  await until(() => daikin!.patches.length === 3);
  expect(daikin!.patches.map((p) => p.body)).toEqual([
    { value: 'cooling' },
    { value: 'on' },
    { value: -3, path: '/operationModes/cooling/setpoints/leavingWaterOffset' },
  ]);
});

test('heatingControl force le décalage quand les deux consignes existent', async () => {
  const { get, registered } = await launch(await fixture('altherma-room'), { heatingControl: 'offset' });
  await until(() => registered.length === 5);
  expect(thermostat(get('Chauffage')).getCharacteristic(Characteristic.TargetTemperature).props.minValue).toBe(-10);
});

test('module LAN à identifiants numériques et partiellement renseigné', async () => {
  const { get, registered } = await launch(await fixture('altherma-lan-numeric-ids'));
  await until(() => registered.length === 5);
  expect(thermostat(get('Chauffage')).getCharacteristic(Target).props.validValues)
    .toEqual([Target.OFF, Target.HEAT, Target.COOL, Target.AUTO]);
  await send(thermostat(get('Eau chaude')), Target, Target.HEAT);
  await until(() => daikin!.patches.length === 1);
  expect(daikin!.patches[0]!.url).toContain('/management-points/2/');
});

test('gainable air-air sans ballon', async () => {
  const { registered } = await launch(await fixture('multi-split-dx4'));
  await until(() => registered.length === 2);
  expect(registered.map((a) => a.displayName)).toEqual(['Chauffage', 'Température extérieure']);
});

test('cloud en panne au redémarrage : les accessoires restent et gardent leur état', async () => {
  const first = await launch(await fixture('altherma-room'));
  await until(() => first.registered.length === 5);
  await until(() => new Storage(join(dir, 'daikin-altherma-cloud')).readJson('devices-cache.json'));
  stop.forEach((f) => f());
  daikin!.nextResponses.push({ status: 500 });
  const second = await launch([], {}, first.registered);
  await new Promise((r) => setTimeout(r, 100));
  expect(second.registered).toHaveLength(0);
  expect(second.unregistered).toHaveLength(0);
  expect(read(thermostat(first.get('Chauffage')), Characteristic.TargetTemperature)).toBe(22);
});

test('désactiver une fonction retire son accessoire', async () => {
  const first = await launch(await fixture('altherma-room'));
  await until(() => first.registered.length === 5);
  stop.forEach((f) => f());
  const second = await launch([], { hotWater: false }, first.registered);
  await until(() => second.unregistered.length === 1);
  expect(second.unregistered[0].displayName).toBe('Eau chaude');
});

test('les capteurs se désactivent un par un', async () => {
  const { registered } = await launch(await fixture('altherma-room'), { tankTemperature: false, waterTemperature: false });
  await until(() => registered.length > 0);
  expect(registered.map((a) => a.displayName)).toEqual(['Chauffage', 'Eau chaude', 'Température extérieure']);
});

test('Daikin ne renvoie aucun appareil : le journal le dit', async () => {
  const { log, registered } = await launch([]);
  await until(() => log.lines.some((l) => l.includes('aucun appareil pour ce compte')));
  expect(registered).toHaveLength(0);
});

test('appareil au format inconnu ou sans rien à piloter : le journal le dit', async () => {
  const { log } = await launch([{ id: 'x', serial: 'SECRET' }, { id: 'y', deviceModel: 'gw', managementPoints: [{ embeddedId: '0', managementPointType: 'gateway' }] }]);
  await until(() => log.lines.some((l) => l.includes('Rien à piloter')));
  const output = log.lines.join('\n');
  expect(output).toContain('format inconnu (champs : id, serial)');
  expect(output).not.toContain('SECRET');
});

test("consigne verrouillée par Daikin : l'accessoire revient à la vraie valeur et reste utilisable", async () => {
  const devices = await fixture('altherma-room');
  const point = devices[0].managementPoints.find((p: any) => p.managementPointType === 'domesticHotWaterTank');
  point.temperatureControl.value.operationModes.heating.setpoints.domesticHotWaterTemperature.settable = false;
  const { get, registered, log } = await launch(devices);
  await until(() => registered.length === 5);
  const target = thermostat(get('Eau chaude')).getCharacteristic(Characteristic.TargetTemperature);
  await target.handleSetRequest(55);
  await until(() => log.lines.some((l) => l.includes('Commande refusée')));
  await until(() => target.value === 48);
  // Sans ça, Maison affiche « Pas de réponse » jusqu'à la lecture suivante.
  expect(await target.handleGetRequest()).toBe(48);
  expect(daikin!.patches).toHaveLength(0);
});

test('ballon : consigne rangée sous un autre mode, `settable` seulement sur l\'ensemble', async () => {
  const devices = await fixture('altherma-room');
  const point = devices[0].managementPoints.find((p: any) => p.managementPointType === 'domesticHotWaterTank');
  const modes = point.temperatureControl.value.operationModes;
  delete modes.heating.setpoints.domesticHotWaterTemperature.settable;
  modes.auto = modes.heating;
  delete modes.heating;
  const { get, registered } = await launch(devices);
  await until(() => registered.length === 5);
  const tank = thermostat(get('Eau chaude'));
  expect(read(tank, Characteristic.TargetTemperature)).toBe(48);
  await send(tank, Characteristic.TargetTemperature, 50);
  // Le faux serveur exige `settable` sur la consigne : seul le chemin envoyé compte ici.
  await until(() => daikin!.patches.length === 1);
  expect(daikin!.patches[0]!.body.path).toBe('/operationModes/auto/setpoints/domesticHotWaterTemperature');
});

test('configuration incomplète : un message, pas de plantage', async () => {
  const { log } = await launch([], { clientSecret: '' });
  expect(log.lines).toEqual(['error: Plugin inactif : configuration incomplète, il manque : clientSecret']);
});

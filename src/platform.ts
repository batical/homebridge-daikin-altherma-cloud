import type { Server } from 'node:https';
import { join } from 'node:path';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { HeatingAccessory } from './accessories/heating.js';
import { HotWaterAccessory } from './accessories/hotWater.js';
import { TemperatureAccessory } from './accessories/temperature.js';
import type { AccessoryContext, PointAccessory } from './accessories/base.js';
import { Auth } from './api/auth.js';
import { startCallbackServer } from './api/callbackServer.js';
import { OnectaClient } from './api/client.js';
import { isClimate, isHotWater, numberOf, stringOf, type GatewayDevice, type ManagementPoint } from './api/model.js';
import { Cloud } from './cloud.js';
import { parseConfig, type PluginConfig } from './config.js';
import { errorMessage } from './log.js';
import { DEFAULT_API_URL, DEFAULT_IDP_URL, PLATFORM_NAME, PLUGIN_NAME, STORAGE_DIR } from './settings.js';
import { Storage } from './storage.js';

const AUTH_REMINDER_MS = 30 * 60_000;
/** La page de retour reste joignable un moment après la connexion, au cas où le navigateur la recharge. */
const CALLBACK_LINGER_MS = 5 * 60_000;

type Kind = 'heating' | 'hotWater' | 'outdoor' | 'tankTemperature' | 'waterTemperature';

export class AlthermaPlatform implements DynamicPlatformPlugin {
  readonly #cached = new Map<string, PlatformAccessory>();
  readonly #active = new Map<string, PointAccessory>();
  readonly #alerts = new Map<string, string>();
  readonly #seen = new Set<string>();
  #callbackServer?: Server;
  #authReminder?: NodeJS.Timeout;
  #callbackLinger?: NodeJS.Timeout;
  #authPending = false;

  constructor(
    private readonly log: Logging,
    rawConfig: PlatformConfig,
    private readonly api: API,
  ) {
    let config: PluginConfig;
    try {
      config = parseConfig(rawConfig);
    } catch (err) {
      log.error(`Plugin inactif : ${errorMessage(err)}`);
      return;
    }
    api.on('didFinishLaunching', () => {
      this.#start(config).catch((err: unknown) => log.error(`Démarrage impossible : ${errorMessage(err)}`));
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.#cached.set(accessory.UUID, accessory);
  }

  async #start(config: PluginConfig): Promise<void> {
    const { log, api } = this;
    const storage = new Storage(join(api.user.storagePath(), STORAGE_DIR));
    const auth = new Auth({
      idpUrl: process.env['DAIKIN_IDP_URL'] ?? DEFAULT_IDP_URL,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: config.redirectUriRaw,
      storage,
      log,
    });
    const client = new OnectaClient(process.env['DAIKIN_API_URL'] ?? DEFAULT_API_URL, auth, log);
    const cloud = new Cloud({
      client,
      auth,
      storage,
      log,
      pollMs: config.pollMs,
      onUpdate: () => this.#sync(config, cloud),
      onAuthRequired: () => void this.#connect(config, auth, storage, cloud),
    });
    api.on('shutdown', () => {
      cloud.stop();
      this.#closeCallback();
    });

    await auth.load();
    await cloud.restore();
    this.#sync(config, cloud);

    if (!auth.authorized && config.callbackUrlPasted) {
      try {
        await auth.completeFromCallback(new URL(config.callbackUrlPasted).searchParams);
        log.info('Connecté au compte Daikin');
      } catch (err) {
        log.error(`L'adresse de retour collée dans la configuration n'a pas marché : ${errorMessage(err)}`);
      }
    }
    if (auth.authorized) {
      cloud.start();
    } else {
      await this.#connect(config, auth, storage, cloud);
    }
  }

  /** Attend que l'utilisateur se connecte chez Daikin, puis lance la lecture. */
  async #connect(config: PluginConfig, auth: Auth, storage: Storage, cloud: Cloud): Promise<void> {
    if (this.#authPending) {
      return;
    }
    this.#closeCallback();
    this.#authPending = true;
    const { log } = this;
    let url: string;
    try {
      url = await auth.authorizationUrl();
    } catch (err) {
      this.#authPending = false;
      log.error(`Connexion Daikin impossible à préparer : ${errorMessage(err)}`);
      return;
    }
    const remind = () => {
      log.warn('Connexion à Daikin nécessaire. Ouvre cette adresse dans un navigateur et connecte-toi avec ton compte Onecta :');
      log.warn(url);
      log.warn("Si la page de retour ne s'affiche pas, copie son adresse complète dans « Adresse de retour » (réglages du plugin) et redémarre Homebridge.");
    };
    try {
      this.#callbackServer = await startCallbackServer({
        redirectUri: config.redirectUri,
        port: config.callbackPort,
        storage,
        authorizationUrl: () => auth.authorizationUrl(),
        onCallback: async (params) => {
          try {
            await auth.completeFromCallback(params);
          } catch (err) {
            log.error(`Connexion Daikin échouée : ${errorMessage(err)}`);
            throw err;
          }
          log.info('Connecté au compte Daikin');
          clearInterval(this.#authReminder);
          this.#authPending = false;
          this.#callbackLinger = setTimeout(() => this.#closeCallback(), CALLBACK_LINGER_MS);
          cloud.start();
        },
      });
    } catch (err) {
      log.warn(`Le port ${config.callbackPort} ne peut pas recevoir le retour de Daikin (${errorMessage(err)}), il faudra copier l'adresse de retour à la main`);
    }
    remind();
    this.#authReminder = setInterval(remind, AUTH_REMINDER_MS);
  }

  #closeCallback(): void {
    clearTimeout(this.#callbackLinger);
    clearInterval(this.#authReminder);
    this.#callbackServer?.close();
    this.#callbackServer = undefined;
    this.#authPending = false;
  }

  /** Crée les accessoires manquants et rafraîchit tous les autres. Ne supprime que ce que la configuration désactive. */
  #sync(config: PluginConfig, cloud: Cloud): void {
    const devices = cloud.devices.filter((d) => !config.ignoredDeviceIds.includes(d.id));
    const zones = devices.flatMap((d) => (d.managementPoints ?? []).filter(isClimate)).length;
    const tanks = devices.flatMap((d) => (d.managementPoints ?? []).filter(isHotWater)).length;

    for (const device of devices) {
      const points = device.managementPoints ?? [];
      const model = device.deviceModel ?? 'Altherma';
      if (!this.#seen.has(device.id)) {
        this.#seen.add(device.id);
        this.log.info(`Appareil Daikin ${model} (${device.id}) : ${points.map((p) => p.managementPointType).join(', ')}`);
        if (!points.some((p) => isClimate(p) || isHotWater(p))) {
          this.log.warn(`Rien à piloter sur l'appareil ${model} : ni chauffage ni eau chaude dans la réponse de Daikin`);
        }
      }
      for (const point of points) {
        const label = (base: string, count: number) => (count > 1 ? `${base} ${pointName(device, point)}` : base);
        if (isClimate(point)) {
          this.#ensure('heating', cloud, device, point, label('Chauffage', zones),
            (ctx) => new HeatingAccessory(ctx, config.heatingControl, model));
        } else if (isHotWater(point) && config.hotWater) {
          this.#ensure('hotWater', cloud, device, point, label('Eau chaude', tanks),
            (ctx) => new HotWaterAccessory(ctx, config.hotWaterBoost, model));
        }
        if (config.tankTemperature && isHotWater(point) && numberOf(point, 'sensoryData', '/tankTemperature') !== undefined) {
          this.#ensure('tankTemperature', cloud, device, point, label('Température ballon', tanks),
            (ctx) => new TemperatureAccessory(ctx, '/tankTemperature', model));
        }
        if (config.waterTemperature && isClimate(point) && numberOf(point, 'sensoryData', '/leavingWaterTemperature') !== undefined) {
          this.#ensure('waterTemperature', cloud, device, point, label('Température eau chauffage', zones),
            (ctx) => new TemperatureAccessory(ctx, '/leavingWaterTemperature', model));
        }
        if (isClimate(point) || isHotWater(point)) {
          this.#reportAlert(device, point);
        }
      }
      const outdoor = points.find((p) => isClimate(p) && numberOf(p, 'sensoryData', '/outdoorTemperature') !== undefined);
      if (outdoor && config.outdoorTemperature) {
        // Une seule sonde par appareil, même avec deux zones de chauffage.
        this.#ensure('outdoor', cloud, device, outdoor, devices.length > 1 ? `Température extérieure ${model}` : 'Température extérieure',
          (ctx) => new TemperatureAccessory(ctx, '/outdoorTemperature', model), 'outdoor');
      }
      this.#reportOffline(device);
    }

    for (const accessory of this.#active.values()) {
      accessory.refresh();
    }
    this.#removeDisabled(config);
  }

  #ensure(
    kind: Kind,
    cloud: Cloud,
    device: GatewayDevice,
    point: ManagementPoint,
    name: string,
    create: (ctx: AccessoryContext) => PointAccessory,
    idSuffix = point.embeddedId,
  ): void {
    const { api } = this;
    const uuid = api.hap.uuid.generate(`${PLUGIN_NAME}:${device.id}:${kind}:${idSuffix}`);
    if (this.#active.has(uuid)) {
      return;
    }
    const cached = this.#cached.get(uuid);
    const accessory = cached ?? new api.platformAccessory(name, uuid);
    accessory.context['kind'] = kind;
    accessory.context['deviceId'] = device.id;
    this.#active.set(uuid, create({
      api, log: this.log, cloud, accessory, deviceId: device.id, embeddedId: point.embeddedId,
    }));
    if (!cached) {
      this.#cached.set(uuid, accessory);
      api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.log.info(`Accessoire ajouté : ${name}`);
    }
  }

  #removeDisabled(config: PluginConfig): void {
    for (const [uuid, accessory] of this.#cached) {
      const { kind, deviceId } = accessory.context as { kind?: Kind; deviceId?: string };
      const disabled = (kind === 'hotWater' && !config.hotWater)
        || (kind === 'outdoor' && !config.outdoorTemperature)
        || (kind === 'tankTemperature' && !config.tankTemperature)
        || (kind === 'waterTemperature' && !config.waterTemperature)
        || (deviceId !== undefined && config.ignoredDeviceIds.includes(deviceId));
      if (disabled) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.#cached.delete(uuid);
        this.#active.delete(uuid);
        this.log.info(`Accessoire retiré : ${accessory.displayName}`);
      }
    }
  }

  #reportAlert(device: GatewayDevice, point: ManagementPoint): void {
    const inError = (point['isInErrorState'] as { value?: unknown } | undefined)?.value === true;
    const code = stringOf(point, 'errorCode') || 'sans code';
    this.#alert(`${device.id}:${point.embeddedId}`, inError ? code : '',
      `La pompe à chaleur signale une erreur (${point.managementPointType}) : ${code}`,
      `Erreur résolue (${point.managementPointType})`);
  }

  #reportOffline(device: GatewayDevice): void {
    this.#alert(`${device.id}:offline`, device.isCloudConnectionUp?.value === false ? 'offline' : '',
      `Le module Wi-Fi de ${device.deviceModel ?? device.id} n'est plus relié au cloud Daikin, les valeurs affichées peuvent dater`,
      `${device.deviceModel ?? device.id} est de nouveau relié au cloud Daikin`);
  }

  /** Journalise un problème une seule fois à son apparition, puis à sa disparition. */
  #alert(key: string, state: string, raised: string, cleared: string): void {
    const previous = this.#alerts.get(key) ?? '';
    if (state !== previous) {
      this.#alerts.set(key, state);
      if (state) {
        this.log.warn(raised);
      } else {
        this.log.info(cleared);
      }
    }
  }
}

function pointName(device: GatewayDevice, point: ManagementPoint): string {
  return stringOf(point, 'name') || point.managementPointSubType || `${device.deviceModel ?? device.id} ${point.embeddedId}`;
}

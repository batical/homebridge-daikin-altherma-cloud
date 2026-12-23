import type { API, Characteristic, PlatformAccessory, Service, WithUUID } from 'homebridge';
import type { Cloud } from '../cloud.js';
import { errorMessage, type Log } from '../log.js';
import { characteristic, findPoint, type ManagementPoint, type Value } from '../api/model.js';

export interface AccessoryContext {
  api: API;
  log: Log;
  cloud: Cloud;
  accessory: PlatformAccessory;
  deviceId: string;
  embeddedId: string;
}

/** Bornes HomeKit d'une température. */
export interface Range {
  minValue: number;
  maxValue: number;
  minStep: number;
}

/** Délai avant de réafficher la vraie valeur : HAP enregistre d'abord celle demandée. */
const REJECT_REFRESH_MS = 300;

type CharacteristicType = WithUUID<new () => Characteristic>;

/** Accessoire lié à un bloc fonctionnel (« management point ») d'un appareil Daikin. */
export abstract class PointAccessory {
  #lastPoint?: ManagementPoint;
  #lastRange = '';

  constructor(protected readonly ctx: AccessoryContext) {}

  /** Pousse l'état connu vers HomeKit. */
  abstract refresh(): void;

  get name(): string {
    return this.ctx.accessory.displayName;
  }

  /** Bloc courant, ou le dernier connu s'il manque dans la réponse. */
  protected get point(): ManagementPoint | undefined {
    return (this.#lastPoint = findPoint(this.ctx.cloud.devices, this.ctx.deviceId, this.ctx.embeddedId) ?? this.#lastPoint);
  }

  protected get Service(): API['hap']['Service'] {
    return this.ctx.api.hap.Service;
  }

  protected get Characteristic(): API['hap']['Characteristic'] {
    return this.ctx.api.hap.Characteristic;
  }

  protected settable(name: string, path?: string): boolean {
    const target = characteristic(this.point, name, path);
    // Certains modules ne précisent `settable` que sur l'ensemble, pas sur chaque consigne.
    return target !== undefined && (target.settable ?? characteristic(this.point, name)?.settable) === true;
  }

  protected write(name: string, value: Value, path?: string): void {
    if (!this.settable(name, path)) {
      const label = path?.split('/').at(-1) ?? name;
      throw new Error(characteristic(this.point, name, path)
        ? `la pompe à chaleur verrouille ce réglage (${label}) dans son état actuel`
        : `la pompe à chaleur ne fournit pas ce réglage (${label})`);
    }
    const { cloud, deviceId, embeddedId } = this.ctx;
    cloud.write({ deviceId, embeddedId, characteristic: name, path }, value);
  }

  /**
   * Branche une commande HomeKit. Un refus est journalisé et la vraie valeur revient dans Maison : renvoyer une
   * erreur à HomeKit laisserait l'accessoire sur « Pas de réponse » jusqu'à la lecture suivante.
   */
  protected onSet(service: Service, type: CharacteristicType, handler: (value: Value) => void | Promise<void>): void {
    service.getCharacteristic(type).onSet(async (value) => {
      try {
        await handler(value as Value);
      } catch (err) {
        this.ctx.log.warn(`[${this.name}] Commande refusée : ${errorMessage(err)}`);
        setTimeout(() => this.refresh(), REJECT_REFRESH_MS);
      }
    });
  }

  /** Met à jour les bornes (seulement si elles changent) puis la valeur, ramenée dans ces bornes. */
  protected updateTarget(service: Service, range: Range, value: number): void {
    const target = service.getCharacteristic(this.Characteristic.TargetTemperature);
    const key = JSON.stringify(range);
    if (key === this.#lastRange) {
      target.updateValue(clamp(value, range));
      return;
    }
    this.#lastRange = key;
    // On élargit, on met la valeur, on resserre : HAP avertit si la valeur sort des bornes à un moment donné.
    const { minValue = range.minValue, maxValue = range.maxValue } = target.props;
    target.setProps({ ...range, minValue: Math.min(minValue, range.minValue), maxValue: Math.max(maxValue, range.maxValue) });
    target.updateValue(clamp(value, range));
    target.setProps({ ...range });
  }

  protected setInfo(model: string): void {
    this.ctx.accessory.getService(this.Service.AccessoryInformation)
      ?.setCharacteristic(this.Characteristic.Manufacturer, 'Daikin')
      .setCharacteristic(this.Characteristic.Model, model)
      .setCharacteristic(this.Characteristic.SerialNumber, `${this.ctx.deviceId}:${this.ctx.embeddedId}`.slice(0, 64));
  }
}

export function clamp(value: number, { minValue, maxValue }: Range): number {
  return Math.min(maxValue, Math.max(minValue, value));
}

export function roundToStep(value: number, step: number): number {
  return Math.round(Math.round(value / step) * step * 100) / 100;
}

export function rangeOf(point: ManagementPoint | undefined, path: string, fallback: Range): Range {
  const c = characteristic(point, 'temperatureControl', path);
  return {
    minValue: c?.minValue ?? fallback.minValue,
    maxValue: c?.maxValue ?? fallback.maxValue,
    minStep: c?.stepValue || fallback.minStep,
  };
}

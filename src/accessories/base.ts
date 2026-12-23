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
    return characteristic(this.point, name, path)?.settable === true;
  }

  protected write(name: string, value: Value, path?: string): void {
    if (!this.settable(name, path)) {
      throw new Error(`${name} n'est pas modifiable dans l'état actuel de la pompe à chaleur`);
    }
    const { cloud, deviceId, embeddedId } = this.ctx;
    cloud.write({ deviceId, embeddedId, characteristic: name, path }, value);
  }

  /** Branche une commande HomeKit ; tout échec immédiat devient une erreur HomeKit, jamais un plantage. */
  protected onSet(service: Service, type: CharacteristicType, handler: (value: Value) => void | Promise<void>): void {
    service.getCharacteristic(type).onSet(async (value) => {
      try {
        await handler(value as Value);
      } catch (err) {
        this.ctx.log.warn(`[${this.name}] Commande refusée : ${errorMessage(err)}`);
        const { HapStatusError, HAPStatus } = this.ctx.api.hap;
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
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

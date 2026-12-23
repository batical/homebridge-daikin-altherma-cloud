import type { Service } from 'homebridge';
import { characteristic, numberOf, stringOf } from '../api/model.js';
import { PointAccessory, rangeOf, roundToStep, type AccessoryContext, type Range } from './base.js';

const RANGE: Range = { minValue: 30, maxValue: 60, minStep: 1 };
const BOOST = 'boost';

/** Ballon d'eau chaude sanitaire : thermostat arrêt/chauffe, plus un interrupteur pour le mode puissant. */
export class HotWaterAccessory extends PointAccessory {
  readonly #service: Service;
  readonly #boost?: Service;

  constructor(ctx: AccessoryContext, withBoost: boolean, model: string) {
    super(ctx);
    this.setInfo(model);
    const { Characteristic, Service } = this;
    const { accessory } = ctx;

    this.#service = accessory.getService(Service.Thermostat) ?? accessory.addService(Service.Thermostat, this.name);
    const { HEAT, OFF } = Characteristic.TargetHeatingCoolingState;
    this.#service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({ validValues: [OFF, HEAT], minValue: OFF, maxValue: HEAT });
    this.onSet(this.#service, Characteristic.TargetHeatingCoolingState, (value) => this.write('onOffMode', value === OFF ? 'off' : 'on'));
    this.onSet(this.#service, Characteristic.TargetTemperature, (value) => {
      const path = this.#path;
      this.write('temperatureControl', roundToStep(Number(value), rangeOf(this.point, path, RANGE).minStep), path);
    });

    const existing = accessory.getServiceById(Service.Switch, BOOST);
    if (withBoost && (existing || characteristic(this.point, 'powerfulMode'))) {
      this.#boost = existing ?? accessory.addService(Service.Switch, `${this.name} Boost`, BOOST);
      this.#boost.addOptionalCharacteristic(Characteristic.ConfiguredName);
      if (!existing) {
        this.#boost.setCharacteristic(Characteristic.ConfiguredName, `${this.name} Boost`);
      }
      this.onSet(this.#boost, Characteristic.On, (value) => this.write('powerfulMode', value ? 'on' : 'off'));
    } else if (existing) {
      accessory.removeService(existing);
    }
    this.refresh();

    const { point } = this;
    const target = numberOf(point, 'temperatureControl', this.#path);
    ctx.log.info(`[${this.name}] consigne ${target === undefined ? 'absente' : `${target} °C`}`
      + `${this.settable('temperatureControl', this.#path) ? '' : ', non modifiable via Daikin'}`
      + ` (chauffe : ${stringOf(point, 'heatupMode') ?? '?'}, régulation : ${stringOf(point, 'setpointMode') ?? '?'})`);
  }

  /** Emplacement de la consigne : dans le mode courant, sinon en chauffage, sinon dans le premier mode qui en a une. */
  get #path(): string {
    const modes = characteristic(this.point, 'temperatureControl', '/operationModes') ?? {};
    const candidates = [stringOf(this.point, 'operationMode') ?? 'heating', 'heating', ...Object.keys(modes)]
      .map((mode) => `/operationModes/${mode}/setpoints/domesticHotWaterTemperature`);
    return candidates.find((path) => characteristic(this.point, 'temperatureControl', path)) ?? candidates[0]!;
  }

  refresh(): void {
    const { Characteristic } = this;
    const on = stringOf(this.point, 'onOffMode') !== 'off';
    const boost = stringOf(this.point, 'powerfulMode') === 'on';
    const path = this.#path;
    const target = numberOf(this.point, 'temperatureControl', path);
    const current = numberOf(this.point, 'sensoryData', '/tankTemperature');

    if (target !== undefined) {
      this.updateTarget(this.#service, rangeOf(this.point, path, RANGE), target);
    }
    if (current !== undefined) {
      this.#service.updateCharacteristic(Characteristic.CurrentTemperature, current);
    }
    const { HEAT, OFF } = Characteristic.CurrentHeatingCoolingState;
    this.#service.updateCharacteristic(Characteristic.TargetHeatingCoolingState, on ? HEAT : OFF);
    // Déduit, comme pour le chauffage : Daikin ne dit pas si le ballon chauffe en ce moment.
    const heating = on && (boost || (current !== undefined && target !== undefined && current < target));
    this.#service.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, heating ? HEAT : OFF);
    this.#boost?.updateCharacteristic(Characteristic.On, boost);
  }
}

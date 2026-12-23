import type { Service } from 'homebridge';
import { numberOf } from '../api/model.js';
import { PointAccessory, type AccessoryContext } from './base.js';

/** Capteur en lecture seule pour l'une des sondes de la pompe (`sensoryData`). */
export class TemperatureAccessory extends PointAccessory {
  readonly #service: Service;

  constructor(ctx: AccessoryContext, private readonly sensor: string, model: string) {
    super(ctx);
    this.setInfo(model);
    const { TemperatureSensor } = this.Service;
    this.#service = ctx.accessory.getService(TemperatureSensor) ?? ctx.accessory.addService(TemperatureSensor, this.name);
    this.#service.getCharacteristic(this.Characteristic.CurrentTemperature).setProps({ minValue: -50, maxValue: 100 });
    this.refresh();
  }

  refresh(): void {
    const value = numberOf(this.point, 'sensoryData', this.sensor);
    if (value !== undefined) {
      this.#service.updateCharacteristic(this.Characteristic.CurrentTemperature, value);
    }
  }
}

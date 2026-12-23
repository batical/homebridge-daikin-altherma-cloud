import type { Service } from 'homebridge';
import { numberOf } from '../api/model.js';
import { PointAccessory, type AccessoryContext } from './base.js';

/** Sonde de température extérieure de la pompe à chaleur. */
export class OutdoorAccessory extends PointAccessory {
  readonly #service: Service;

  constructor(ctx: AccessoryContext, model: string) {
    super(ctx);
    this.setInfo(model);
    const { TemperatureSensor } = this.Service;
    this.#service = ctx.accessory.getService(TemperatureSensor) ?? ctx.accessory.addService(TemperatureSensor, this.name);
    this.#service.getCharacteristic(this.Characteristic.CurrentTemperature).setProps({ minValue: -50, maxValue: 60 });
    this.refresh();
  }

  refresh(): void {
    const value = numberOf(this.point, 'sensoryData', '/outdoorTemperature');
    if (value !== undefined) {
      this.#service.updateCharacteristic(this.Characteristic.CurrentTemperature, value);
    }
  }
}

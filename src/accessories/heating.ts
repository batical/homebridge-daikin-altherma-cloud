import type { Service } from 'homebridge';
import type { HeatingControl } from '../config.js';
import { characteristic, numberOf, stringOf } from '../api/model.js';
import { PointAccessory, rangeOf, roundToStep, type AccessoryContext, type Range } from './base.js';

type Kind = Exclude<HeatingControl, 'auto'>;

const SETPOINTS: Record<Kind, { name: string; label: string; range: Range }> = {
  room: { name: 'roomTemperature', label: 'consigne ambiante', range: { minValue: 10, maxValue: 30, minStep: 0.5 } },
  leavingWater: { name: 'leavingWaterTemperature', label: "température d'eau", range: { minValue: 5, maxValue: 65, minStep: 1 } },
  offset: { name: 'leavingWaterOffset', label: "décalage de température d'eau", range: { minValue: -10, maxValue: 10, minStep: 1 } },
};

/** Laisse le temps à un changement de mode envoyé par la même scène d'arriver avant la consigne. */
const SCENE_DELAY_MS = 100;

/** Zone de chauffage/rafraîchissement, exposée comme un thermostat. */
export class HeatingAccessory extends PointAccessory {
  readonly #service: Service;
  readonly #control: HeatingControl;

  constructor(ctx: AccessoryContext, control: HeatingControl, model: string) {
    super(ctx);
    this.#control = control;
    this.setInfo(model);
    const { Characteristic, Service } = this;
    this.#service = ctx.accessory.getService(Service.Thermostat) ?? ctx.accessory.addService(Service.Thermostat, this.name);

    const states = this.#supportedStates();
    this.#service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({ validValues: states, minValue: Math.min(...states), maxValue: Math.max(...states) });
    this.onSet(this.#service, Characteristic.TargetHeatingCoolingState, (value) => this.#setState(Number(value)));
    this.onSet(this.#service, Characteristic.TargetTemperature, (value) => this.#setTarget(Number(value)));
    this.refresh();

    const { kind } = this.#setpoint();
    ctx.log.info(`[${this.name}] piloté par ${kind ? SETPOINTS[kind].label : 'marche/arrêt seulement'}`);
  }

  refresh(): void {
    const { Characteristic } = this;
    const { kind, path } = this.#setpoint();
    const target = kind && numberOf(this.point, 'temperatureControl', path);
    if (kind && target !== undefined) {
      this.updateTarget(this.#service, rangeOf(this.point, path, SETPOINTS[kind].range), target);
    }
    const current = this.#currentTemperature(kind);
    if (current !== undefined) {
      this.#service.updateCharacteristic(Characteristic.CurrentTemperature, current);
    }
    this.#service.updateCharacteristic(Characteristic.TargetHeatingCoolingState, this.#targetState());
    this.#service.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, this.#currentState(kind, current, target));
  }

  get #mode(): string {
    return stringOf(this.point, 'operationMode') ?? 'heating';
  }

  get #on(): boolean {
    return stringOf(this.point, 'onOffMode') !== 'off';
  }

  /** Consigne à piloter dans le mode courant : celle qui est modifiable, selon la régulation de l'installation. */
  #setpoint(): { kind?: Kind; path: string } {
    const auto: Kind[] = stringOf(this.point, 'controlMode') === 'leavingWaterTemperature'
      ? ['leavingWater', 'offset', 'room']
      : ['room', 'leavingWater', 'offset'];
    const order = this.#control === 'auto' ? auto : [this.#control, ...auto.filter((k) => k !== this.#control)];
    const paths = order.map((kind) => ({ kind, path: `/operationModes/${this.#mode}/setpoints/${SETPOINTS[kind].name}` }));
    return paths.find(({ path }) => this.settable('temperatureControl', path))
      ?? paths.find(({ path }) => numberOf(this.point, 'temperatureControl', path) !== undefined)
      ?? { path: '' };
  }

  #currentTemperature(kind: Kind | undefined): number | undefined {
    const room = numberOf(this.point, 'sensoryData', '/roomTemperature');
    const water = numberOf(this.point, 'sensoryData', '/leavingWaterTemperature');
    return kind === 'leavingWater' ? water ?? room : room ?? water;
  }

  #toState(mode: string): number {
    const { AUTO, COOL, HEAT } = this.Characteristic.TargetHeatingCoolingState;
    if (mode.startsWith('heating')) {
      return HEAT;
    }
    return mode === 'cooling' ? COOL : AUTO;
  }

  #supportedStates(): number[] {
    // Une pompe « chauffage seul » n'annonce que `heating` : les autres modes n'apparaissent pas dans Maison.
    const available = characteristic<string>(this.point, 'operationMode')?.values ?? [];
    const states = new Set([this.#mode, ...available.filter((m) => ['heating', 'cooling', 'auto'].includes(m))].map((m) => this.#toState(m)));
    if (characteristic(this.point, 'onOffMode')) {
      states.add(this.Characteristic.TargetHeatingCoolingState.OFF);
    }
    return [...states].sort();
  }

  #targetState(): number {
    return this.#on ? this.#toState(this.#mode) : this.Characteristic.TargetHeatingCoolingState.OFF;
  }

  /** Daikin ne dit pas si la pompe tourne réellement : on le déduit de l'écart à la consigne. */
  #currentState(kind: Kind | undefined, current?: number, target?: number): number {
    const { COOL, HEAT, OFF } = this.Characteristic.CurrentHeatingCoolingState;
    if (!this.#on) {
      return OFF;
    }
    const mode = this.#toState(this.#mode);
    const { AUTO } = this.Characteristic.TargetHeatingCoolingState;
    if (kind !== 'room' || current === undefined || target === undefined) {
      return mode === AUTO ? OFF : mode;
    }
    if (current < target) {
      return mode === COOL ? OFF : HEAT;
    }
    return current > target && mode !== HEAT ? COOL : OFF;
  }

  #setState(state: number): void {
    const { AUTO, COOL, OFF } = this.Characteristic.TargetHeatingCoolingState;
    if (state === OFF) {
      this.write('onOffMode', 'off');
      return;
    }
    const wanted = state === COOL ? 'cooling' : state === AUTO ? 'auto' : 'heating';
    // `heatingDay` et `heatingNight` sont déjà du chauffage.
    if (!this.#mode.startsWith(wanted)) {
      // Le mode d'abord : la pompe ne démarre pas une minute dans l'ancien.
      this.write('operationMode', wanted);
    }
    if (this.settable('onOffMode')) {
      this.write('onOffMode', 'on');
    }
  }

  async #setTarget(value: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, SCENE_DELAY_MS));
    const { kind, path } = this.#setpoint();
    if (!kind) {
      throw new Error("l'appareil n'expose aucune consigne dans ce mode");
    }
    const range = rangeOf(this.point, path, SETPOINTS[kind].range);
    this.write('temperatureControl', roundToStep(value, range.minStep), path);
  }
}

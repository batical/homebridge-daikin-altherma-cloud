/** Forme des réponses ONECTA. Tout est optionnel : la doc prévient que les appareils réels s'en écartent. */
export interface Characteristic<T = unknown> {
  value?: T;
  settable?: boolean;
  values?: T[];
  minValue?: number;
  maxValue?: number;
  stepValue?: number;
}

export interface ManagementPoint {
  embeddedId: string;
  managementPointType: string;
  managementPointSubType?: string;
  [characteristic: string]: unknown;
}

export interface GatewayDevice {
  id: string;
  deviceModel?: string;
  type?: string;
  isCloudConnectionUp?: Characteristic<boolean>;
  managementPoints?: ManagementPoint[];
}

/** Adresse d'une valeur modifiable dans l'API. */
export interface Target {
  deviceId: string;
  embeddedId: string;
  characteristic: string;
  path?: string;
}

export type Value = string | number | boolean;

export function targetKey(t: Target): string {
  return [t.deviceId, t.embeddedId, t.characteristic, t.path ?? ''].join('|');
}

export function findPoint(devices: GatewayDevice[], deviceId: string, embeddedId: string): ManagementPoint | undefined {
  return devices
    .find((d) => d.id === deviceId)
    ?.managementPoints?.find((p) => p.embeddedId === embeddedId && isUserFacing(p));
}

/** Certains modules réutilisent un embeddedId pour plusieurs blocs : on ne vise que ceux qu'on pilote. */
function isUserFacing(p: ManagementPoint): boolean {
  return isClimate(p) || isHotWater(p);
}

export function isClimate(p: ManagementPoint): boolean {
  return p.managementPointType === 'climateControl';
}

export function isHotWater(p: ManagementPoint): boolean {
  return p.managementPointType === 'domesticHotWaterTank' || p.managementPointType === 'domesticHotWaterFlowThrough';
}

/** Lit une caractéristique, en descendant éventuellement dans `value` avec un chemin « /a/b/c ». */
export function characteristic<T = unknown>(
  point: ManagementPoint | undefined,
  name: string,
  path?: string,
): Characteristic<T> | undefined {
  let node: unknown = point?.[name];
  if (path) {
    node = (node as Characteristic | undefined)?.value;
    for (const key of path.split('/').filter(Boolean)) {
      node = isObject(node) ? node[key] : undefined;
    }
  }
  return isObject(node) ? (node as Characteristic<T>) : undefined;
}

export function numberOf(point: ManagementPoint | undefined, name: string, path?: string): number | undefined {
  const value = characteristic(point, name, path)?.value;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function stringOf(point: ManagementPoint | undefined, name: string): string | undefined {
  const value = characteristic(point, name)?.value;
  return typeof value === 'string' ? value : undefined;
}

export function setValue(devices: GatewayDevice[], target: Target, value: Value): void {
  const node = characteristic(findPoint(devices, target.deviceId, target.embeddedId), target.characteristic, target.path);
  if (node) {
    node.value = value;
  }
}

export function getValue(devices: GatewayDevice[], target: Target): unknown {
  return characteristic(findPoint(devices, target.deviceId, target.embeddedId), target.characteristic, target.path)?.value;
}

/** Ne garde que ce qui ressemble à un appareil ; lève une erreur si la réponse n'est pas une liste. */
export function parseDevices(body: unknown, onIgnored: (entry: string) => void = () => undefined): GatewayDevice[] {
  if (!Array.isArray(body)) {
    throw new Error("réponse inattendue de Daikin (ce n'est pas une liste d'appareils)");
  }
  return body.filter((d): d is GatewayDevice => {
    const valid = isObject(d) && typeof d['id'] === 'string' && Array.isArray(d['managementPoints']);
    if (!valid) {
      // Les noms de champs suffisent au diagnostic, sans exposer de numéro de série dans le journal.
      onIgnored(isObject(d) ? Object.keys(d).join(', ') : typeof d);
    }
    return valid;
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

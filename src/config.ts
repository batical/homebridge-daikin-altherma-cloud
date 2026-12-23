import type { PlatformConfig } from 'homebridge';
import { DEFAULT_POLL_MINUTES, MIN_POLL_MINUTES } from './settings.js';

export type HeatingControl = 'auto' | 'room' | 'leavingWater' | 'offset';

export interface PluginConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: URL;
  /** URI telle que saisie : Daikin la compare caractère par caractère à celle du portail. */
  redirectUriRaw: string;
  callbackPort: number;
  callbackUrlPasted?: string;
  pollMs: number;
  heatingControl: HeatingControl;
  hotWater: boolean;
  hotWaterBoost: boolean;
  outdoorTemperature: boolean;
  tankTemperature: boolean;
  waterTemperature: boolean;
  ignoredDeviceIds: string[];
}

export class ConfigError extends Error {}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function parseConfig(raw: PlatformConfig): PluginConfig {
  const clientId = text(raw['clientId']);
  const clientSecret = text(raw['clientSecret']);
  const redirectUriRaw = text(raw['redirectUri']);
  const missing = Object.entries({ clientId, clientSecret, redirectUri: redirectUriRaw })
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length > 0) {
    throw new ConfigError(`configuration incomplète, il manque : ${missing.join(', ')}`);
  }

  let redirectUri: URL;
  try {
    redirectUri = new URL(redirectUriRaw);
  } catch {
    throw new ConfigError(`redirectUri n'est pas une URL valide : ${redirectUriRaw}`);
  }
  if (redirectUri.protocol !== 'https:') {
    throw new ConfigError('redirectUri doit commencer par https:// (exigé par Daikin)');
  }

  const minutes = Number(raw['pollMinutes'] ?? DEFAULT_POLL_MINUTES);
  const port = Number(raw['callbackPort'] || redirectUri.port || 443);
  const control = text(raw['heatingControl']);

  return {
    clientId,
    clientSecret,
    redirectUri,
    redirectUriRaw,
    callbackPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : 443,
    callbackUrlPasted: text(raw['callbackUrlPasted']) || undefined,
    pollMs: Math.max(MIN_POLL_MINUTES, Number.isFinite(minutes) ? minutes : DEFAULT_POLL_MINUTES) * 60_000,
    heatingControl: control === 'room' || control === 'leavingWater' || control === 'offset' ? control : 'auto',
    hotWater: raw['hotWater'] !== false,
    hotWaterBoost: raw['hotWaterBoost'] !== false,
    outdoorTemperature: raw['outdoorTemperature'] !== false,
    tankTemperature: raw['tankTemperature'] !== false,
    waterTemperature: raw['waterTemperature'] !== false,
    ignoredDeviceIds: Array.isArray(raw['ignoredDeviceIds']) ? raw['ignoredDeviceIds'].map(text).filter(Boolean) : [],
  };
}

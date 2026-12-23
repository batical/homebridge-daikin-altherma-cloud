import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as hap from '@homebridge/hap-nodejs';
import { EventEmitter } from 'node:events';
import type { API } from 'homebridge';
import { vi } from 'vitest';

export async function fixture(name: string): Promise<any[]> {
  return JSON.parse(await readFile(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
}

export function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'altherma-test-'));
}

export function fakeLog() {
  const lines: string[] = [];
  const add = (level: string) => (message: string) => void lines.push(`${level}: ${message}`);
  return { lines, info: add('info'), warn: add('warn'), error: add('error'), debug: () => undefined };
}

/** API Homebridge minimale, bâtie sur le vrai HAP-NodeJS pour que les bornes HomeKit soient validées. */
export function fakeApi(storagePath: string) {
  const events = new EventEmitter();
  const registered: any[] = [];
  const unregistered: any[] = [];
  class TestAccessory extends hap.Accessory {
    context: Record<string, unknown> = {};
  }
  const api = {
    hap,
    platformAccessory: TestAccessory,
    user: { storagePath: () => storagePath },
    on: (event: string, listener: () => void) => events.on(event, listener),
    registerPlatformAccessories: (_plugin: string, _platform: string, list: any[]) => registered.push(...list),
    unregisterPlatformAccessories: (_plugin: string, _platform: string, list: any[]) => unregistered.push(...list),
  };
  return { api: api as unknown as API, events, registered, unregistered };
}

export function until(check: () => unknown, timeout = 4_000): Promise<unknown> {
  return vi.waitFor(async () => {
    if (!(await check())) {
      throw new Error(`condition jamais remplie : ${String(check)}`);
    }
  }, { timeout, interval: 10 });
}

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Petits fichiers JSON/texte, écrits de façon atomique et lisibles par le seul utilisateur Homebridge. */
export class Storage {
  #queue: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string) {}

  async readText(name: string): Promise<string | undefined> {
    try {
      return await readFile(join(this.dir, name), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
  }

  /** Un fichier absent ou corrompu vaut « rien » : on repart de zéro plutôt que de bloquer. */
  async readJson<T>(name: string): Promise<T | undefined> {
    const raw = await this.readText(name);
    if (raw === undefined) {
      return undefined;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  writeText(name: string, content: string): Promise<void> {
    const job = this.#queue.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const target = join(this.dir, name);
      const temp = `${target}.tmp`;
      await writeFile(temp, content, { mode: 0o600 });
      await rename(temp, target);
    });
    this.#queue = job.catch(() => undefined);
    return job;
  }

  writeJson(name: string, value: unknown): Promise<void> {
    return this.writeText(name, JSON.stringify(value, null, 2));
  }

  async remove(name: string): Promise<void> {
    await rm(join(this.dir, name), { force: true });
  }
}

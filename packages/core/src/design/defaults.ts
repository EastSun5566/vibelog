import { readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesignWorkspace } from './workspace.js';

const DEFAULTS = fileURLToPath(new URL('../../defaults/', import.meta.url));

async function listFiles(root: string, directory = root): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(root, path)));
    else if (entry.isFile()) files.push(relative(root, path).split(sep).join('/'));
  }
  return files.sort();
}

/** Reads a design that ships with the engine, e.g. `default`. */
export async function loadBundledDesign(name = 'default'): Promise<DesignWorkspace> {
  if (!/^[a-z0-9-]+$/u.test(name)) throw new Error('Invalid design name');
  const root = join(DEFAULTS, name);
  const files: Record<string, string> = {};
  for (const path of await listFiles(root)) files[path] = await readFile(join(root, path), 'utf8');
  return { files };
}

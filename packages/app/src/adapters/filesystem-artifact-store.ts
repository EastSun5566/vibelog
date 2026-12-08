import { createReadStream } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { dirname, relative, resolve, sep } from 'node:path';
import type { ArtifactStore, StoredObject } from '../ports/artifact-store.js';
import { cleanPath, contentType } from './object-paths.js';

const ARTIFACT_ID = /^[0-9a-f-]{36}$/u;

/**
 * Artifacts in a local directory, laid out like the bucket (`artifacts/<id>/<path>`), for
 * development and tests without S3. Content types come from file extensions, as when the S3
 * store uploads a directory. Refused in production by the configuration.
 */
export class FilesystemArtifactStore implements ArtifactStore {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }
  private artifactDirectory(artifactId: string): string {
    if (!ARTIFACT_ID.test(artifactId)) throw new Error('Invalid artifact id');
    return resolve(this.root, 'artifacts', artifactId);
  }
  private file(artifactId: string, path: string): string {
    const base = this.artifactDirectory(artifactId);
    const full = resolve(base, ...cleanPath(path).split('/'));
    if (!full.startsWith(`${base}${sep}`)) throw new Error('Unsafe object path');
    return full;
  }
  async uploadDirectory(artifactId: string, localDirectory: string): Promise<void> {
    await mkdir(dirname(this.artifactDirectory(artifactId)), { recursive: true });
    await cp(resolve(localDirectory), this.artifactDirectory(artifactId), { recursive: true });
  }
  async materializeArtifact(artifactId: string, localDirectory: string): Promise<void> {
    await mkdir(resolve(localDirectory), { recursive: true });
    for (const path of await this.listObjects(artifactId)) {
      const target = resolve(localDirectory, ...path.split('/'));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, await readFile(this.file(artifactId, path)));
    }
  }
  async copyArtifact(sourceId: string, destinationId: string): Promise<void> {
    const source = this.artifactDirectory(sourceId);
    const destination = this.artifactDirectory(destinationId);
    await mkdir(destination, { recursive: true });
    if ((await this.listObjects(sourceId)).length)
      await cp(source, destination, { recursive: true });
  }
  async putObject(artifactId: string, path: string, body: string | Uint8Array): Promise<void> {
    if (!path || path.startsWith('/'))
      throw new Error('Object path must be relative and non-empty');
    const full = this.file(artifactId, path);
    await mkdir(dirname(full), { recursive: true });
    const temporary = `${full}.${randomUUID()}.tmp`;
    await writeFile(temporary, body);
    await rename(temporary, full);
  }
  async listObjects(artifactId: string): Promise<string[]> {
    const base = this.artifactDirectory(artifactId);
    let entries;
    try {
      entries = await readdir(base, { recursive: true, withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw cause;
    }
    return entries
      .filter((entry) => entry.isFile() && !entry.name.endsWith('.tmp'))
      .map((entry) => relative(base, resolve(entry.parentPath, entry.name)).split(sep).join('/'))
      .sort((left, right) => left.localeCompare(right));
  }
  async readObject(artifactId: string, path: string): Promise<StoredObject | null> {
    const full = this.file(artifactId, path);
    try {
      if (!(await stat(full)).isFile()) return null;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw cause;
    }
    return {
      body: Readable.toWeb(createReadStream(full)) as ReadableStream<Uint8Array>,
      contentType: contentType(path),
    };
  }
  async deleteArtifact(artifactId: string): Promise<void> {
    await rm(this.artifactDirectory(artifactId), { recursive: true, force: true });
  }
}

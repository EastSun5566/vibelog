import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { ReleaseRecord, ReleaseRegistry, ReleaseStore } from './publish.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const FILE = /^[^/\\]+(?:\/[^/\\]+)*$/u;

/**
 * Releases on a local disk, served by any static file server, for development, the browser
 * smoke test and self-hosting:
 *
 *     <root>/<blogId>/releases/<releaseId>/…   the files of each release, never changed
 *     <root>/<blogId>/records/<releaseId>.json what the registry knows about each release
 *     <root>/<blogId>/current                  a symlink to the live release
 *
 * Activation replaces `current` with `rename(2)`, which is atomic: a server following the link
 * sees either the old release or the new one, never a mix or nothing. The compare-and-swap is
 * serialized within this process only; two processes must not activate the same blog at once.
 */
export function createDirectoryReleaseHost(root: string): {
  store: ReleaseStore;
  registry: ReleaseRegistry;
  /** The directory a static server serves for the blog. */
  currentPath(blogId: string): string;
} {
  const base = resolve(root);
  const blog = (blogId: string) => {
    if (!ID.test(blogId)) throw new Error(`Invalid blog id: ${blogId}`);
    return join(base, blogId);
  };
  const releaseDir = (blogId: string, releaseId: string) => {
    if (!ID.test(releaseId)) throw new Error(`Invalid release id: ${releaseId}`);
    return join(blog(blogId), 'releases', releaseId);
  };
  const recordPath = (blogId: string, releaseId: string) => {
    if (!ID.test(releaseId)) throw new Error(`Invalid release id: ${releaseId}`);
    return join(blog(blogId), 'records', `${releaseId}.json`);
  };
  const current = (blogId: string) => join(blog(blogId), 'current');
  const liveId = async (blogId: string): Promise<string | null> => {
    try {
      const target = await readlink(current(blogId));
      return target.split('/').at(-1) ?? null;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw cause;
    }
  };
  /** One activation at a time per blog. */
  const queues = new Map<string, Promise<unknown>>();
  const serialized = <T>(blogId: string, work: () => Promise<T>): Promise<T> => {
    const run = (queues.get(blogId) ?? Promise.resolve()).then(work, work);
    queues.set(
      blogId,
      run.catch(() => undefined),
    );
    return run;
  };

  const store: ReleaseStore = {
    async put(blogId, releaseId, file, body) {
      const directory = releaseDir(blogId, releaseId);
      if (
        !FILE.test(file.path) ||
        file.path.includes('\0') ||
        file.path.split('/').some((part) => part === '..' || part === '.')
      )
        throw new Error(`Invalid release path: ${file.path}`);
      const target = resolve(directory, file.path);
      if (!target.startsWith(`${directory}${sep}`))
        throw new Error(`Invalid release path: ${file.path}`);
      await mkdir(dirname(target), { recursive: true });
      const temporary = `${target}.${randomUUID()}.tmp`;
      await writeFile(temporary, body);
      await rename(temporary, target);
    },
    async discard(blogId, releaseId) {
      if ((await liveId(blogId)) === releaseId)
        throw new Error('Refusing to discard the live release');
      await rm(releaseDir(blogId, releaseId), { recursive: true, force: true });
    },
  };

  const registry: ReleaseRegistry = {
    async record(release) {
      const path = recordPath(release.blogId, release.id);
      await mkdir(dirname(path), { recursive: true });
      // `wx`: a release is recorded once and never changed.
      await writeFile(path, `${JSON.stringify(release, null, 2)}\n`, { flag: 'wx' });
    },
    async get(blogId, releaseId) {
      try {
        const release = JSON.parse(
          await readFile(recordPath(blogId, releaseId), 'utf8'),
        ) as ReleaseRecord;
        return release.blogId === blogId ? release : null;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw cause;
      }
    },
    live: liveId,
    activate(blogId, releaseId, expectedLiveId) {
      return serialized(blogId, async () => {
        if (!(await registry.get(blogId, releaseId)))
          throw new Error('This blog has no such release');
        if ((await liveId(blogId)) !== expectedLiveId) return false;
        const link = current(blogId);
        const temporary = `${link}.${randomUUID()}.tmp`;
        await symlink(join('releases', releaseId), temporary);
        await rename(temporary, link);
        return true;
      });
    },
  };
  return { store, registry, currentPath: current };
}

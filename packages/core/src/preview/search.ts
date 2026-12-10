import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { ContentSnapshot } from '../content/types.js';
import { writeSearchIndex } from '../publisher/search.js';

/**
 * Pagefind indexes for previews, one per content snapshot, built on first use and kept on disk.
 * An index depends only on the content (ADR-008), so design edits never rebuild it, and a
 * preview never searches another snapshot's index. The oldest indexes are removed past
 * `maxSnapshots`.
 */
export interface PreviewSearchCache {
  /** A file of the snapshot's index, e.g. `pagefind-component-ui.js`, or null. */
  read(content: ContentSnapshot, path: string): Promise<Buffer | null>;
}

export function createPreviewSearchCache(options: {
  directory: string;
  maxSnapshots?: number;
}): PreviewSearchCache {
  const base = resolve(options.directory);
  const max = Math.max(1, options.maxSnapshots ?? 8);
  const built = new Map<string, Promise<string>>();

  const index = (content: ContentSnapshot): Promise<string> => {
    const existing = built.get(content.id);
    if (existing) {
      built.delete(content.id);
      built.set(content.id, existing);
      return existing;
    }
    const directory = join(base, content.id);
    const building = (async () => {
      await rm(directory, { recursive: true, force: true });
      await mkdir(directory, { recursive: true });
      await writeSearchIndex(content, directory);
      return directory;
    })();
    built.set(content.id, building);
    building.catch(() => built.delete(content.id));
    while (built.size > max) {
      const [oldest] = built.keys();
      if (oldest === undefined) break;
      built.delete(oldest);
      void rm(join(base, oldest), { recursive: true, force: true });
    }
    return building;
  };

  return {
    async read(content, path) {
      if (!/^[A-Za-z0-9._/-]+$/u.test(path) || path.split('/').some((part) => part === '..'))
        return null;
      const directory = await index(content);
      const file = resolve(directory, path);
      if (!file.startsWith(`${directory}${sep}`)) return null;
      try {
        return await readFile(file);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EISDIR') return null;
        throw cause;
      }
    },
  };
}

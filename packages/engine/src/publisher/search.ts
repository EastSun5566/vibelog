import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as pagefind from 'pagefind';
import type { ContentSnapshot } from '../content/types.js';

/** Bump when the records below change shape, so cached indexes are rebuilt. */
export const SEARCH_RECORD_VERSION = 1;

/** Identifies a search index: content and site only. Design changes never rebuild search. */
export function searchIndexIdentity(content: ContentSnapshot, siteUrl: string): string {
  return createHash('sha256')
    .update(`${content.id}\0${new URL(siteUrl).origin}\0${String(SEARCH_RECORD_VERSION)}`)
    .digest('hex');
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Builds the Pagefind index from the content snapshot with custom records, not from rendered
 * pages: a design cannot hide, duplicate or break what search finds. Pagefind runs one shared
 * service per process, so builds are serialized.
 */
export function writeSearchIndex(
  content: ContentSnapshot,
  outputPath: string,
): Promise<{ pages: number }> {
  const run = async () => {
    const created = await pagefind.createIndex({ forceLanguage: content.site.language });
    if (!created.index || created.errors.length)
      throw new Error(
        `Pagefind could not start: ${created.errors.join('; ') || 'index unavailable'}`,
      );
    const { index } = created;
    try {
      for (const post of content.posts) {
        const added = await index.addCustomRecord({
          url: post.path,
          content: `${post.title}\n${post.text}`,
          language: content.site.language,
          meta: {
            title: post.title,
            description: post.description,
            date: post.publishedAt.slice(0, 10),
          },
          filters: post.tags.length ? { tags: post.tags.map((tag) => tag.name) } : {},
          sort: { date: post.publishedAt },
        });
        if (added.errors.length)
          throw new Error(`Pagefind rejected ${post.path}: ${added.errors.join('; ')}`);
      }
      const written = await index.writeFiles({ outputPath });
      if (written.errors.length)
        throw new Error(`Pagefind could not write: ${written.errors.join('; ')}`);
      await waitForSearchFiles(outputPath);
      return { pages: content.posts.length };
    } finally {
      await index.deleteIndex();
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/** The files Pagefind wrote: their paths and sizes, or null while one is still empty. */
async function listing(outputPath: string): Promise<string | null> {
  const entries = await readdir(outputPath, { recursive: true, withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const { size } = await stat(path);
    if (size === 0) return null;
    files.push(`${path}\0${String(size)}`);
  }
  return files.sort().join('\n');
}

async function entryComplete(outputPath: string): Promise<boolean> {
  try {
    const entry = JSON.parse(await readFile(join(outputPath, 'pagefind-entry.json'), 'utf8')) as {
      languages?: Record<string, { hash?: string }>;
    };
    const languages = Object.values(entry.languages ?? {});
    if (!languages.length) return false;
    for (const { hash } of languages)
      if (!hash || !(await stat(join(outputPath, `pagefind.${hash}.pf_meta`))).size) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Pagefind can answer `writeFiles` before the last files are on disk (seen under load: an empty
 * `pagefind-entry.json`). The release is hashed and then uploaded, so a file that changes in
 * between fails the publish. Wait until the entry is complete and no file changes for a moment.
 */
export async function waitForSearchFiles(outputPath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let previous: string | null = null;
  for (;;) {
    const current = (await entryComplete(outputPath)) ? await listing(outputPath) : null;
    if (current !== null && current === previous) return;
    if (Date.now() > deadline) throw new Error('Pagefind did not finish writing the search index');
    previous = current;
    await sleep(25);
  }
}

/** Stops Pagefind's background service so the process can exit. */
export async function closeSearch(): Promise<void> {
  await pagefind.close();
}

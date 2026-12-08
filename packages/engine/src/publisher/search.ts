import { createHash } from 'node:crypto';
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
      return { pages: content.posts.length };
    } finally {
      await index.deleteIndex();
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/** Stops Pagefind's background service so the process can exit. */
export async function closeSearch(): Promise<void> {
  await pagefind.close();
}

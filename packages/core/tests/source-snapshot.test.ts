import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContentSourceName,
  createDevBuilder,
  createSourceSnapshot,
  writeSourceSnapshot,
} from '../src/index.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const author = { name: 'Writer', bio: 'Notes about design.' };
const posts = [
  {
    id: 'one',
    title: 'First',
    slug: 'first',
    date: '2026-01-03T00:00:00Z',
    updatedAt: '2026-01-04T00:00:00Z',
    tags: ['Design', ' design '],
    content: '## First\n\nBody with `code`.',
  },
  {
    id: 'two',
    title: '',
    slug: 'Second Post',
    date: '2026-01-02T00:00:00Z',
    tags: ['Notes'],
    content: 'Second body.',
  },
  { id: 'three', title: 'Hidden', slug: 'hidden', date: '2026-01-01T00:00:00Z', content: 'x' },
];
const site = { title: 'Writer’s blog', language: 'en' };

async function files(dir: string): Promise<Record<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const result: Record<string, string> = {};
  for (const entry of entries.filter((item) => item.isFile())) {
    const path = join(entry.parentPath, entry.name);
    result[relative(dir, path)] = await readFile(path, 'utf8');
  }
  return result;
}

describe('createSourceSnapshot', () => {
  it('writes the same snapshot as the dev builder, without its template', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibelog-source-'));
    roots.push(root);
    const direct = await createSourceSnapshot(join(root, 'direct'), {
      posts,
      author,
      site,
      excludedSlugs: ['hidden'],
    });

    await writeFile(join(root, 'vibelog.config.json'), JSON.stringify({ site }));
    const builder = createDevBuilder({
      root,
      contentSource: {
        name: ContentSourceName.HACKMD,
        getPosts: () => Promise.resolve({ posts }),
        getAuthor: () => Promise.resolve(author),
      },
    });
    await builder.prepare({ installDependencies: false });
    const summary = await builder.fetchContent({ excludedSlugs: ['hidden'] });
    await writeSourceSnapshot(builder.vibelogDir, join(root, 'built'), summary);

    expect(direct.summary).toEqual(summary);
    expect(await files(join(root, 'direct'))).toEqual(await files(join(root, 'built')));
    expect(Object.keys(await files(join(root, 'direct'))).sort()).toEqual([
      'content/author.md',
      'content/blog/first.md',
      'content/blog/second-post.md',
      'source.json',
    ]);
    expect(direct.snapshot.site).toEqual({
      title: site.title,
      description: author.bio,
      language: 'en',
    });
  });

  it('refuses an import with no selected article', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibelog-source-'));
    roots.push(root);
    await expect(
      createSourceSnapshot(join(root, 'out'), {
        posts,
        author,
        site,
        excludedSlugs: ['first', 'second-post', 'hidden'],
      }),
    ).rejects.toThrow('No articles selected');
  });
});

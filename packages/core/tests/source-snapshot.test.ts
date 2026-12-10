import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readSourceArtifact } from '../src/content/import-source.js';
import { createSourceProfile } from '../src/source/profile.js';
import { createSourceSnapshot } from '../src/source/snapshot.js';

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

async function workDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vibelog-source-'));
  roots.push(root);
  return root;
}

describe('createSourceSnapshot', () => {
  it('writes the selected posts, the author and source.json', async () => {
    const root = await workDir();
    const { snapshot, summary } = await createSourceSnapshot(root, {
      posts,
      author,
      site,
      excludedSlugs: ['hidden'],
    });
    const profile = {
      postCount: 2,
      tagCount: 2,
      averageLength: 'short',
      codeUsage: 'some',
      imageUsage: 'none',
      mathUsage: 'none',
    };
    expect(snapshot).toEqual({
      version: 1,
      site: { title: site.title, description: author.bio, language: 'en' },
      author,
      contentProfile: profile,
    });
    expect(await files(root)).toEqual({
      'source.json': `${JSON.stringify(snapshot, null, 2)}\n`,
      'content/author.md': '---\nname: Writer\n---\nNotes about design.\n',
      'content/blog/first.md': [
        '---',
        'title: First',
        'description: Body with code.',
        "date: '2026-01-03T00:00:00.000Z'",
        'slug: first',
        "updatedDate: '2026-01-04T00:00:00.000Z'",
        'tags:',
        '  - name: Design',
        '    slug: design',
        '---',
        '## First',
        '',
        'Body with `code`.',
        '',
      ].join('\n'),
      'content/blog/second-post.md': [
        '---',
        'title: Untitled',
        'description: Second body.',
        "date: '2026-01-02T00:00:00.000Z'",
        'slug: second-post',
        'tags:',
        '  - name: Notes',
        '    slug: notes',
        '---',
        'Second body.',
        '',
      ].join('\n'),
    });
    expect(summary.contentProfile).toEqual(profile);
    expect(summary.posts.map(({ slug, included, tags }) => ({ slug, included, tags }))).toEqual([
      { slug: 'first', included: true, tags: [{ name: 'Design', slug: 'design' }] },
      { slug: 'second-post', included: true, tags: [{ name: 'Notes', slug: 'notes' }] },
      { slug: 'hidden', included: false, tags: [] },
    ]);
  });

  it('writes what the import reads', async () => {
    const root = await workDir();
    await createSourceSnapshot(root, { posts, author, site, excludedSlugs: ['hidden'] });
    const raw = await readSourceArtifact(root);
    expect(raw.posts.map((post) => [post.slug, post.title, post.updatedAt])).toEqual([
      ['first', 'First', '2026-01-04T00:00:00.000Z'],
      ['second-post', 'Untitled', null],
    ]);
    expect(raw.author).toEqual(author);
  });

  it('replaces whatever the directory held', async () => {
    const root = await workDir();
    await createSourceSnapshot(root, { posts, author, site });
    await createSourceSnapshot(root, { posts, author, site, excludedSlugs: ['hidden', 'first'] });
    expect(Object.keys(await files(join(root, 'content', 'blog')))).toEqual(['second-post.md']);
  });

  it('refuses an import with no selected article', async () => {
    const root = await workDir();
    await expect(
      createSourceSnapshot(root, {
        posts,
        author,
        site,
        excludedSlugs: ['first', 'second-post', 'hidden'],
      }),
    ).rejects.toThrow('No articles selected');
  });
});

describe('createSourceProfile', () => {
  it('uses deterministic length and feature thresholds without an LLM', () => {
    expect(
      createSourceProfile([
        {
          content: `${'a'.repeat(1_500)}\n\n\`\`\`ts\nconst value = 1;\n\`\`\`\n\n![image](https://example.com/a.png)\n\n$$x^2$$`,
          tags: ['AI', 'Code'],
        },
        {
          content: `${'b'.repeat(1_500)}\n\n\`inline\`\n\n![image](https://example.com/b.png)`,
          tags: ['ai'],
        },
        { content: 'plain', tags: ['Writing'] },
      ]),
    ).toEqual({
      postCount: 3,
      tagCount: 3,
      averageLength: 'medium',
      codeUsage: 'frequent',
      imageUsage: 'frequent',
      mathUsage: 'some',
    });
  });
});

// Captures the V2 (Astro) rendering of the fixture posts as the V3 regression baseline.
// Writes fixtures/source (a frozen source artifact, as the app stores it) and fixtures/golden.
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ContentSourceName,
  DEFAULT_DESIGN_V2,
  buildBlog,
  createDevBuilder,
  sanitizeMarkdown,
} from '@vibelog/core';
import { parseFrontMatter } from '@vibelog/core/frontmatter';
import { parse, serialize, type DefaultTreeAdapterMap } from 'parse5';

const engineRoot = fileURLToPath(new URL('../', import.meta.url));
const coreFixtures = fileURLToPath(new URL('../../core/tests/fixtures/content/', import.meta.url));
const site = 'https://writer.example.com';

interface FixturePost {
  id: string;
  title: string;
  slug: string;
  date: string;
  updatedAt?: string;
  tags: string[];
  content: string;
}

interface Fallback {
  id?: string;
  title?: string;
  date?: string;
  tags?: string[];
}

async function fixturePosts(): Promise<FixturePost[]> {
  const posts: FixturePost[] = [];
  const fromFile = async (path: string, fallback: Fallback) => {
    const { data, content } = parseFrontMatter(await readFile(path, 'utf8'));
    const text = (value: unknown, otherwise?: string) =>
      typeof value === 'string' ? value : String(otherwise);
    const when = (value: unknown, otherwise?: string) =>
      new Date(value instanceof Date ? value : text(value, otherwise));
    posts.push({
      id: text(data.id ?? data.slug, fallback.id),
      title: text(data.title, fallback.title),
      slug: text(data.slug ?? data.id, fallback.id),
      date: when(data.date, fallback.date).toISOString(),
      ...(data.updatedAt ? { updatedAt: when(data.updatedAt).toISOString() } : {}),
      tags: Array.isArray(data.tags) ? data.tags.map(String) : (fallback.tags ?? []),
      // HackMdSource sanitizes every note body before it reaches the builder.
      content: sanitizeMarkdown(content),
    });
  };
  for (const name of ['first-post.md', 'second-post.md'])
    await fromFile(join(coreFixtures, 'blog', name), { tags: ['Testing'] });
  await fromFile(join(coreFixtures, 'markdown-fidelity.md'), {
    id: 'markdown-fidelity',
    title: 'Markdown fidelity',
    date: '2024-02-01T00:00:00.000Z',
    tags: ['Markdown'],
  });
  await fromFile(join(coreFixtures, 'hackmd-compatibility.md'), {
    id: 'hackmd-compatibility',
    title: 'HackMD compatibility',
    date: '2024-03-01T00:00:00.000Z',
    tags: ['Markdown', 'HackMD'],
  });
  const local = join(engineRoot, 'fixtures', 'posts');
  for (const name of (await readdir(local)).sort())
    await fromFile(join(local, name), { id: name.slice(0, -3) });
  return posts;
}

type Node = DefaultTreeAdapterMap['node'];

function findBody(node: Node): Node | null {
  if ('attrs' in node && node.attrs.some((attribute) => attribute.name === 'data-pagefind-body'))
    return node;
  for (const child of 'childNodes' in node ? node.childNodes : []) {
    const found = findBody(child);
    if (found) return found;
  }
  return null;
}

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== 'pagefind' && entry.name !== '_astro')
        files.push(...(await listFiles(root, path)));
    } else files.push(path);
  }
  return files.sort();
}

const work = await mkdtemp(join(tmpdir(), 'vibelog-golden-'));
try {
  const posts = await fixturePosts();
  const authorFile = parseFrontMatter(await readFile(join(coreFixtures, 'author.md'), 'utf8'));
  const author = { name: String(authorFile.data.name as string), bio: authorFile.content.trim() };
  await writeFile(
    join(work, 'vibelog.config.json'),
    JSON.stringify({
      site: { title: 'Fixture Journal', description: author.bio, language: 'zh-Hant' },
    }),
  );
  const builder = createDevBuilder({
    root: work,
    contentSource: {
      name: ContentSourceName.HACKMD,
      getPosts: () => Promise.resolve({ posts }),
      getAuthor: () => Promise.resolve(author),
    },
  });
  await builder.prepare({ installDependencies: false });
  const summary = await builder.fetchContent({ excludedSlugs: [] });
  const sourceDir = join(engineRoot, 'fixtures', 'source');
  const { writeSourceSnapshot } = await import('@vibelog/core');
  await writeSourceSnapshot(builder.vibelogDir, sourceDir, summary);

  const workDir = join(work, 'compile');
  const outDir = join(workDir, 'dist');
  await buildBlog({ sourceDir, design: DEFAULT_DESIGN_V2, workDir, outDir, site });

  const goldenDir = join(engineRoot, 'fixtures', 'golden');
  await rm(goldenDir, { recursive: true, force: true });
  await mkdir(join(goldenDir, 'articles'), { recursive: true });
  for (const post of summary.posts) {
    const html = await readFile(join(outDir, 'blog', post.slug, 'index.html'), 'utf8');
    const body = findBody(parse(html));
    if (!body || !('childNodes' in body)) throw new Error(`No article body in ${post.slug}`);
    // The article body's inner HTML: the Markdown output V3 must reproduce.
    await writeFile(join(goldenDir, 'articles', `${post.slug}.html`), `${serialize(body)}\n`);
  }
  await writeFile(
    join(goldenDir, 'syntax.css'),
    await readFile(join(outDir, 'syntax.css'), 'utf8'),
  );
  await writeFile(
    join(goldenDir, 'files.json'),
    `${JSON.stringify(await listFiles(outDir), null, 2)}\n`,
  );
  for (const name of ['rss.xml', 'llms.txt', 'robots.txt'])
    await writeFile(join(goldenDir, name), await readFile(join(outDir, name), 'utf8'));
  await mkdir(join(goldenDir, 'markdown'), { recursive: true });
  for (const post of summary.posts)
    await writeFile(
      join(goldenDir, 'markdown', `${post.slug}.md`),
      await readFile(join(outDir, 'blog', post.slug, 'index.md'), 'utf8'),
    );
  console.log(`Captured ${String(summary.posts.length)} articles into ${goldenDir}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

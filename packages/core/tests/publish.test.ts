import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { buildSite, type BuildSiteResult } from '../src/publisher/build-site.js';
import { closeSearch } from '../src/publisher/search.js';
import { SITE, fixtureSnapshot, fixtures } from './helpers.js';

let content: ContentSnapshot;
let output: string;
let result: BuildSiteResult;

beforeAll(async () => {
  content = await fixtureSnapshot();
  output = await mkdtemp(join(tmpdir(), 'vibelog-engine-publish-'));
  result = await buildSite({
    content,
    design: await loadBundledDesign(),
    siteUrl: SITE,
    outputDir: join(output, 'dist'),
  });
}, 120_000);

afterAll(async () => {
  await closeSearch();
  await rm(output, { recursive: true, force: true });
});

const golden = (name: string) => readFile(join(fixtures, 'golden', name), 'utf8');
const built = (name: string) => readFile(join(output, 'dist', name), 'utf8');

describe('buildSite', () => {
  it('publishes every page and file V2 published, without Astro', async () => {
    const v2 = JSON.parse(await golden('files.json')) as string[];
    // V2 shipped its own stylesheet names and a favicon; V3 ships content-addressed assets.
    const v2Pages = v2.filter((path) => !/\.(css|svg)$/u.test(path));
    for (const path of v2Pages) expect(result.files, path).toContain(path);
    expect(result.files.some((path) => /^assets\/theme\.[0-9a-f]{12}\.css$/u.test(path))).toBe(
      true,
    );
    expect(result.warnings).toEqual([]);
  });

  it('writes the same feeds, robots.txt, llms.txt and Markdown exports as V2', async () => {
    expect(await built('rss.xml')).toBe(await golden('rss.xml'));
    expect(await built('robots.txt')).toBe(await golden('robots.txt'));
    expect(await built('llms.txt')).toBe(await golden('llms.txt'));
    for (const post of content.posts)
      expect(await built(`blog/${post.slug}/index.md`), post.slug).toBe(
        await golden(`markdown/${post.slug}.md`),
      );
  });

  it('lists public pages in the sitemap, not search or 404', async () => {
    const index = await built('sitemap-index.xml');
    expect(index).toContain('<loc>https://writer.example.com/sitemap-0.xml</loc>');
    const sitemap = await built('sitemap-0.xml');
    expect(sitemap).toContain('<loc>https://writer.example.com/blog/code-and-math/</loc>');
    expect(sitemap).not.toContain('/search/');
    expect(sitemap).not.toContain('404');
  });

  it('writes a Pagefind index from the content snapshot', async () => {
    const files = await readdir(join(output, 'dist', 'pagefind'));
    expect(files).toContain('pagefind.js');
    expect(files).toContain('pagefind-component-ui.js');
    expect(files.some((name) => name.startsWith('pagefind-entry'))).toBe(true);
  });
});

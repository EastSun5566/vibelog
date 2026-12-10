import { createHash } from 'node:crypto';
import { appendFile, cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { buildSite, type BuildSiteResult } from '../src/publisher/build-site.js';
import { findHidingRules, type ElementInfo } from '../src/publisher/css-visibility.js';
import {
  releaseContentType,
  scanRelease,
  validateRelease,
  type ReleaseExpectation,
} from '../src/publisher/release.js';
import { closeSearch } from '../src/publisher/search.js';
import { createRouteManifest } from '../src/routes/manifest.js';
import type { Diagnostic } from '../src/shared/diagnostics.js';
import { SITE, fixtureSnapshot } from './helpers.js';

let content: ContentSnapshot;
let workspace: string;
let built: string;
let result: BuildSiteResult;
let expectation: ReleaseExpectation;
let copies = 0;

beforeAll(async () => {
  content = await fixtureSnapshot();
  workspace = await mkdtemp(join(tmpdir(), 'vibelog-engine-release-'));
  built = join(workspace, 'built');
  result = await buildSite({
    content,
    design: await loadBundledDesign(),
    siteUrl: SITE,
    outputDir: built,
  });
  expectation = {
    content,
    routes: createRouteManifest(content).routes,
    designCssPath: result.designCssPath,
    search: true,
  };
}, 120_000);

afterAll(async () => {
  await closeSearch();
  await rm(workspace, { recursive: true, force: true });
});

/** A copy of the built release to damage. */
async function copy(): Promise<string> {
  copies += 1;
  const target = join(workspace, `copy-${String(copies)}`);
  await cp(built, target, { recursive: true });
  return target;
}

async function check(root: string): Promise<Diagnostic[]> {
  const scanned = await scanRelease(root);
  return [...scanned.diagnostics, ...(await validateRelease(root, scanned.manifest, expectation))];
}

const codes = (diagnostics: Diagnostic[], severity: Diagnostic['severity'] = 'error') =>
  diagnostics.filter((item) => item.severity === severity).map((item) => item.code);

const firstPost = () => `blog/${content.posts[0]?.slug ?? ''}/index.html`;

describe('scanRelease', () => {
  it('lists every file with its size, hash and content type', async () => {
    const { manifest, diagnostics } = await scanRelease(built);
    expect(diagnostics).toEqual([]);
    const paths = manifest.files.map((file) => file.path);
    for (const path of result.files) expect(paths).toContain(path);
    expect(paths).toEqual([...paths].sort());
    const rss = manifest.files.find((file) => file.path === 'rss.xml');
    const body = await readFile(join(built, 'rss.xml'));
    expect(rss).toEqual({
      path: 'rss.xml',
      bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      contentType: 'application/xml; charset=utf-8',
    });
    expect(manifest.totalBytes).toBe(manifest.files.reduce((sum, file) => sum + file.bytes, 0));
  });

  it('uses the content types the S3 artifact store sets', () => {
    expect(releaseContentType('blog/a/index.html')).toBe('text/html; charset=utf-8');
    expect(releaseContentType('pagefind/wasm.en.pagefind')).toBe('application/octet-stream');
    expect(releaseContentType('pagefind/pagefind.js')).toBe('text/javascript; charset=utf-8');
    expect(releaseContentType('README')).toBe('application/octet-stream');
  });

  it('refuses symlinks, which could point outside the release', async () => {
    const root = await copy();
    await symlink('/etc/passwd', join(root, 'passwd.txt'));
    const { manifest, diagnostics } = await scanRelease(root);
    expect(codes(diagnostics)).toEqual(['release.not-a-file']);
    expect(manifest.files.map((file) => file.path)).not.toContain('passwd.txt');
  });
});

describe('validateRelease', () => {
  it('accepts the release buildSite wrote', async () => {
    // The fixture links to `/blog/other/` on purpose: a writer's broken link is only a warning.
    const diagnostics = await check(built);
    expect(codes(diagnostics)).toEqual([]);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: 'release.broken-article-link',
        message: expect.stringContaining('/blog/other/') as unknown,
      }),
    ]);
  });

  it('reports missing and unexpected files', async () => {
    const root = await copy();
    await rm(join(root, 'rss.xml'));
    await writeFile(join(root, 'notes.txt'), 'left behind');
    const diagnostics = await check(root);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'release.missing-file', path: 'rss.xml' }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'release.unexpected-file', path: 'notes.txt' }),
    );
  });

  it('reports broken site links outside articles, and only warns inside them', async () => {
    const root = await copy();
    const path = join(root, firstPost());
    const html = await readFile(path, 'utf8');
    await writeFile(
      path,
      html
        .replace('<div class="vibe-post-content prose">', '$&<p><a href="/blog/gone/">gone</a></p>')
        .replace('</body>', '<a href="/nowhere/">nowhere</a></body>'),
    );
    const diagnostics = await check(root);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'release.broken-link', path: firstPost() }),
    );
    expect(codes(diagnostics, 'warning')).toEqual(['release.broken-article-link']);
    expect(diagnostics.filter((item) => item.code === 'release.broken-link')).toHaveLength(1);
  });

  it('resolves encoded paths, queries and fragments', async () => {
    const root = await copy();
    const path = join(root, 'index.html');
    const html = await readFile(path, 'utf8');
    await writeFile(
      path,
      html.replace(
        '</body>',
        '<a href="/blog/?page=1#top">a</a><a href="/rss%2Exml">b</a><a href="https://elsewhere.example/x">c</a></body>',
      ),
    );
    expect(codes(await check(root))).toEqual([]);
  });

  it('requires exactly one article on every post page', async () => {
    const root = await copy();
    const path = join(root, firstPost());
    const html = await readFile(path, 'utf8');
    await writeFile(path, html.replace('class="vibe-post-content prose"', 'class="prose"'));
    expect(await check(root)).toContainEqual(
      expect.objectContaining({ code: 'release.missing-article', path: firstPost() }),
    );
  });

  it('checks pages again as written, so a page changed after rendering is caught', async () => {
    const root = await copy();
    const path = join(root, 'index.html');
    const html = await readFile(path, 'utf8');
    await writeFile(path, html.replace('</body>', '<script>alert(1)</script></body>'));
    expect(await check(root)).toContainEqual(
      expect.objectContaining({ code: 'document.unsafe', path: 'index.html' }),
    );
  });

  it('reports design CSS that hides the article or the search box', async () => {
    const root = await copy();
    const css = join(root, result.designCssPath.slice(1));
    await appendFile(
      css,
      [
        'main .vibe-post-content { display: none }',
        'body > main { opacity: 0 }',
        'body > .site-shell > main { opacity: 0 }',
        '.vibe-search { visibility: hidden }',
        '@media print { .vibe-post-content { display: none } }',
        '.vibe-post-content[hidden] { display: none }',
        '.vibe-post-content p { display: none }',
      ].join('\n'),
    );
    const hidden = (await check(root)).filter((item) => item.code === 'release.content-hidden');
    expect(hidden.map((item) => item.message)).toEqual([
      '`main .vibe-post-content { display: none }` hides the article',
      '`body>.site-shell>main { opacity: 0 }` hides the article',
      '`body>.site-shell>main { opacity: 0 }` hides the search box',
      '`.vibe-search { visibility: hidden }` hides the search box',
    ]);
    expect(hidden[0]).toMatchObject({
      path: result.designCssPath.slice(1),
      line: expect.any(Number) as unknown,
    });
  });

  it('enforces size limits', async () => {
    const { manifest } = await scanRelease(built);
    const [first] = manifest.files;
    if (!first) throw new Error('empty release');
    const huge = {
      ...manifest,
      files: [{ ...first, bytes: 64 * 1024 * 1024 }, ...manifest.files.slice(1)],
    };
    expect(codes(await validateRelease(built, huge, expectation))).toEqual([
      'release.file-too-large',
    ]);
  });
});

describe('findHidingRules', () => {
  const chain: ElementInfo[] = [
    { tag: 'html', id: null, classes: [] },
    { tag: 'body', id: null, classes: ['dark'] },
    { tag: 'main', id: 'top', classes: ['site'] },
    { tag: 'div', id: null, classes: ['vibe-post-content', 'prose'] },
  ];
  const selectors = (css: string) => findHidingRules(css, chain).map((rule) => rule.selector);

  it('matches type, class, id and :root selectors with descendant and child combinators', () => {
    expect(selectors(':root .prose { display: none }')).toEqual([':root .prose']);
    expect(selectors('#top > div.prose { visibility: collapse }')).toEqual(['#top>div.prose']);
    expect(selectors('body.dark main { content-visibility: hidden }')).toEqual(['body.dark main']);
    expect(selectors('html > main { display: none }')).toEqual([]);
    expect(selectors('.light .prose { display: none }')).toEqual([]);
  });

  it('knows which declarations hide', () => {
    expect(selectors('.prose { opacity: 0.0 }')).toEqual(['.prose']);
    expect(selectors('.prose { font-size: 0 }')).toEqual(['.prose']);
    expect(selectors('.prose { transform: scale(0) }')).toEqual(['.prose']);
    expect(selectors('.prose { opacity: 0.5; display: block; transform: scale(1) }')).toEqual([]);
  });

  it('skips selectors it cannot decide statically', () => {
    expect(
      selectors('.prose:hover, .prose::before, [class] .prose, h1 + .prose { display: none }'),
    ).toEqual([]);
  });
});

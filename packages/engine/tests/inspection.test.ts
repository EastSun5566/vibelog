import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { createMemoryDesignStore } from '../src/design/revisions.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import { createPlaywrightInspector } from '../src/inspection/playwright.js';
import type { Inspector, InspectionResult } from '../src/inspection/types.js';
import {
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewService,
  type PreviewService,
  type PreviewSource,
} from '../src/preview/session.js';
import { createPreviewSearchCache } from '../src/preview/search.js';
import { closeSearch } from '../src/publisher/search.js';
import { createRenderer, type Renderer } from '../src/renderer/renderer.js';
import { SITE, fixtureSnapshot } from './helpers.js';

// Real Chromium. Skipped where none is installed (CI installs one for `pnpm check`).
const executablePath = process.env.CHROMIUM_PATH;
const available = existsSync(executablePath ?? chromium.executablePath());

const THEME = 'styles/theme.css';
const MOBILE = { width: 390, height: 844 };
const TABLET = { width: 768, height: 1024 };
const DESKTOP = { width: 1440, height: 900 };

let content: ContentSnapshot;
let design: DesignWorkspace;
let renderer: Renderer;
let preview: PreviewService;
let inspector: Inspector;
let post: string;
let scratch: string;

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  renderer = createRenderer({ isolation: 'inline' });
  scratch = await mkdtemp(join(tmpdir(), 'vibelog-inspection-'));
  preview = createPreviewService({
    designs: createMemoryDesignStore(),
    drafts: createMemoryDraftPointer(),
    sessions: createMemoryPreviewSessionStore(),
    content: {
      current: () => Promise.resolve(content),
      get: () => Promise.resolve(content),
    },
    renderer,
    siteUrl: () => SITE,
    defaultDesign: () => Promise.resolve(design),
    studioOrigin: 'https://studio.example.com',
    search: createPreviewSearchCache({ directory: scratch }),
  });
  inspector = createPlaywrightInspector({ executablePath, maxPages: 30 });
  post = content.posts.find((item) => item.html.includes('<img'))?.path ?? '/';
});

afterAll(async () => {
  await inspector.close();
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
});

/** The default design with `css` appended to the theme, as a pinned preview source. */
async function designWith(css: string, files: Record<string, string> = {}): Promise<PreviewSource> {
  const { session } = await preview.open({ userId: 'writer', blogId: 'blog' });
  const theme = `${design.files[THEME] ?? ''}\n${css}`;
  const { result } = await preview.apply(session.id, 'writer', {
    expectedSequence: session.sequence,
    changes: [
      { type: 'write', path: THEME, content: theme },
      ...Object.entries(files).map(([path, text]) => ({
        type: 'write' as const,
        path,
        content: text,
      })),
    ],
  });
  // Static validation accepts every one of these designs: only a browser shows the problem.
  expect(result.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
  expect(result.ok).toBe(true);
  return preview.source(session.id, 'writer');
}

/** A source with hand-written pages, for what designs cannot express (scripts, other hosts). */
const pages = (html: Record<string, string>): PreviewSource => ({
  sequence: 1,
  hash: 'hand-written',
  routes: Object.keys(html),
  serve: (path) =>
    Promise.resolve(
      html[path] === undefined
        ? { kind: 'not-found' }
        : { kind: 'page', status: 200, html: html[path], diagnostics: [] },
    ),
});

const codes = (result: InspectionResult, width?: number) =>
  [
    ...new Set(
      result.pages
        .filter((page) => width === undefined || page.viewport.width === width)
        .flatMap((page) => page.diagnostics.map((item) => item.code)),
    ),
  ].sort();

describe.skipIf(!available)('browser inspection', () => {
  it('finds nothing wrong with the default design on any route and viewport', async () => {
    const source = await designWith('');
    const result = await inspector.inspect(source, {
      routes: source.routes,
      viewports: [MOBILE, TABLET, DESKTOP],
    });
    expect(result.pages).toHaveLength(source.routes.length * 3);
    expect(result.diagnostics).toEqual([]);
    expect(result.previewRevision).toBe(source.hash);
    for (const page of result.pages) {
      expect(page.status).toBe(200);
      expect(page.metrics.documentWidth).toBe(page.viewport.width);
      expect(page.metrics.nodeCount).toBeGreaterThan(20);
      expect(page.metrics.brokenImageCount).toBe(0);
    }
    // The fixture post links an image on another host: answered with a placeholder, not fetched.
    expect(result.blockedRequests).toContain('https://images.example.com/photo.png');
  }, 60_000);

  it('detects a fixed-width layout that overflows on small screens', async () => {
    const source = await designWith('.post-list { width: 1100px; max-width: none; }');
    const result = await inspector.inspect(source, {
      routes: ['/'],
      viewports: [MOBILE, TABLET, DESKTOP],
    });
    expect(codes(result, 390)).toContain('inspect.horizontal-overflow');
    expect(codes(result, 768)).toContain('inspect.horizontal-overflow');
    expect(codes(result, 1440)).not.toContain('inspect.horizontal-overflow');
    const overflow = result.diagnostics.find((item) => item.code === 'inspect.horizontal-overflow');
    expect(overflow).toMatchObject({ route: '/', severity: 'error' });
    expect(overflow?.message).toMatch(/1\d{3}px wide in a 390px viewport/u);
    expect(overflow?.message).toContain('section.post-list');
    expect(result.pages[0]?.metrics.documentWidth).toBeGreaterThan(1100);
  }, 30_000);

  it('detects low contrast, a hidden article and navigation hidden on mobile', async () => {
    const source = await designWith(
      [
        '.post-card-meta { color: #e2e2e2; }',
        '.prose { opacity: 0; }',
        '@media (max-width: 600px) { .site-nav { display: none; } }',
      ].join('\n'),
    );
    const result = await inspector.inspect(source, {
      routes: ['/', post],
      viewports: [MOBILE, DESKTOP],
    });
    expect(codes(result, 390)).toEqual(
      expect.arrayContaining([
        'a11y.color-contrast',
        'inspect.article-hidden',
        'inspect.navigation-hidden',
      ]),
    );
    expect(codes(result, 1440)).not.toContain('inspect.navigation-hidden');
    const hidden = result.diagnostics.find((item) => item.code === 'inspect.article-hidden');
    expect(hidden).toMatchObject({ route: post });
    expect(hidden?.message).toContain('opacity: 0');
    const contrast = result.diagnostics.find((item) => item.code === 'a11y.color-contrast');
    expect(contrast?.excerpt).toContain('post-card-meta');
  }, 30_000);

  it('detects a broken image and clipped text in the design', async () => {
    const home = design.files['templates/home.liquid'] ?? '';
    const source = await designWith(
      '.intro h1 { overflow: hidden; white-space: nowrap; width: 6rem; }',
      {
        'templates/home.liquid': home.replace(
          '</section>',
          '<img src="/no-such-image.png" alt="Masthead"></section>',
        ),
      },
    );
    const result = await inspector.inspect(source, { routes: ['/'], viewports: [DESKTOP] });
    expect(codes(result)).toEqual(
      expect.arrayContaining(['inspect.broken-image', 'inspect.clipped-content']),
    );
    expect(result.pages[0]?.metrics.brokenImageCount).toBe(1);
  }, 30_000);

  it('reports console errors and keeps every request inside the browser', async () => {
    // Counts connections, not requests: a TLS attempt to this plain server would count too.
    let hits = 0;
    const server = createServer((_request, response) => {
      response.end('reached');
    });
    server.on('connection', () => {
      hits += 1;
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const local = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    try {
      const result = await inspector.inspect(
        pages({
          '/': `<!DOCTYPE html><html lang="en"><head><title>Probe</title></head><body><main><h1>Probe</h1>
<img src="https://tracker.example.com/pixel.png" alt="pixel">
<img src="https://${local}/internal.png" alt="internal">
<script>fetch('http://${local}/exfiltrate')</script>
</main></body></html>`,
        }),
        { routes: ['/'], viewports: [DESKTOP] },
      );
      expect(hits).toBe(0);
      expect(result.blockedRequests).toEqual(
        expect.arrayContaining([
          'https://tracker.example.com/pixel.png',
          `https://${local}/internal.png`,
        ]),
      );
      // The inline script is refused by the page's CSP: an error the design would cause.
      expect(codes(result)).toContain('inspect.console-error');
    } finally {
      server.close();
    }
  }, 30_000);

  it('takes bounded screenshots', async () => {
    const source = await designWith('');
    const result = await inspector.inspect(source, {
      routes: ['/', post],
      viewports: [MOBILE, DESKTOP],
      screenshots: 2,
    });
    expect(result.screenshots).toHaveLength(2);
    expect(result.screenshots.map((shot) => [shot.route, shot.viewport.width])).toEqual([
      ['/', 390],
      ['/', 1440],
    ]);
    for (const shot of result.screenshots) {
      const image = Buffer.from(shot.data, 'base64');
      expect(image.subarray(0, 2).toString('hex')).toBe('ffd8');
      expect(shot.bytes).toBe(image.length);
    }
  }, 30_000);

  it('stops when aborted and keeps working afterwards', async () => {
    const source = await designWith('');
    const controller = new AbortController();
    const running = inspector.inspect(
      source,
      { routes: source.routes, viewports: [MOBILE, TABLET, DESKTOP] },
      { signal: controller.signal },
    );
    setTimeout(() => {
      controller.abort(new Error('cancelled'));
    }, 100);
    await expect(running).rejects.toThrow();
    const again = await inspector.inspect(source, { routes: ['/'], viewports: [MOBILE] });
    expect(again.pages).toHaveLength(1);
  }, 60_000);
});

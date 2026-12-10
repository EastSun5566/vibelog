// Serves built sites with a plain static file server and checks them in Chromium.
// Usage: tsx scripts/browser-smoke.ts <fixture-site-dir> <paginated-site-dir>
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { chromium, type BrowserContext, type FrameLocator, type Page } from '@playwright/test';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

async function serve(
  root: string,
  { html, cors = false }: { html?: string; cors?: boolean } = {},
): Promise<{ server: Server; origin: string }> {
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (html) {
      response.writeHead(200, { 'content-type': TYPES['.html'] }).end(html);
      return;
    }
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname);
    let file = normalize(join(root, path));
    if (file !== root && !file.startsWith(root + sep)) {
      response.writeHead(403).end();
      return;
    }
    let status = 200;
    try {
      if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
      await stat(file);
    } catch {
      file = join(root, '404.html');
      status = 404;
    }
    response.writeHead(status, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      // A sandboxed preview frame has an opaque origin, so its module scripts and Pagefind
      // fetches are cross-origin requests even to the server that sent the page.
      ...(cors ? { 'access-control-allow-origin': '*' } : {}),
    });
    createReadStream(file).pipe(response);
  };
  const server = createServer((request, response) => {
    void handle(request, response);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
}

const [siteArgument, pagedArgument] = process.argv.slice(2);
if (!siteArgument || !pagedArgument)
  throw new Error('Usage: browser-smoke.ts <fixture-site-dir> <paginated-site-dir>');
const siteDir = resolve(siteArgument);
const pagedDir = resolve(pagedArgument);
const site = await serve(siteDir);
const paged = await serve(pagedDir);
// CHROMIUM_PATH points at a preinstalled browser when Playwright's own download is absent.
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
);
const results: { name: string; ok: boolean; ms?: number; error?: string }[] = [];

async function check(name: string, run: () => Promise<void>): Promise<void> {
  const started = performance.now();
  try {
    await run();
    results.push({ name, ok: true, ms: Math.round(performance.now() - started) });
  } catch (error) {
    results.push({
      name,
      ok: false,
      error: (error instanceof Error ? error.message : String(error)).split('\n')[0],
    });
  }
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function openPage(context: BrowserContext): Promise<{ page: Page; errors: string[] }> {
  const page = await context.newPage();
  const errors: string[] = [];
  // Failed loads are reported below with their URL, so the bare console line is skipped.
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
      errors.push(`${message.location().url}: ${message.text()}`);
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on(
    'response',
    (response) =>
      response.status() >= 400 && errors.push(`${String(response.status())} ${response.url()}`),
  );
  return { page, errors };
}

const context = await browser.newContext();

await check('home lists newest posts and links them', async () => {
  const { page, errors } = await openPage(context);
  const response = await page.goto(`${site.origin}/`);
  assert(response?.status() === 200, `status ${String(response?.status())}`);
  assert(
    (await page.locator('a[href="/blog/code-and-math/"]').count()) > 0,
    'newest post not linked',
  );
  assert(errors.length === 0, errors.join('; '));
});

await check('post renders Markdown, code and MathML', async () => {
  const { page, errors } = await openPage(context);
  await page.goto(`${site.origin}/blog/code-and-math/`);
  const article = page.locator('[class~="vibe-post-content"]');
  assert((await article.count()) === 1, 'expected one article body');
  assert(
    (await article.innerText()).includes('This post mixes Chinese and English.'),
    'body text missing',
  );
  assert((await page.locator('math').count()) > 0, 'math missing');
  assert((await page.locator('pre code').count()) > 0, 'code block missing');
  assert(errors.length === 0, errors.join('; '));
});

await check('Content-Security-Policy blocks inline scripts and other hosts', async () => {
  const { page } = await openPage(context);
  const violations: string[] = [];
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) violations.push(message.text());
  });
  await page.goto(`${site.origin}/blog/code-and-math/`);
  assert(violations.length === 0, `violations on load: ${violations.join('; ')}`);
  const blocked = await page.evaluate(async () => {
    const script = document.createElement('script');
    script.textContent = 'window.__inlineRan = true';
    document.head.append(script);
    const fetched = await fetch('https://example.com/').then(
      () => true,
      () => false,
    );
    return { inlineRan: 'inlineRan' in window || '__inlineRan' in window, fetched };
  });
  assert(!blocked.inlineRan, 'an inline script ran');
  assert(!blocked.fetched, 'a request to another host was allowed');
  assert(
    violations.length >= 2,
    `expected the two attempts to be reported, got ${String(violations.length)}`,
  );
});

await check('archive pagination links pages 1 to 3', async () => {
  const { page, errors } = await openPage(context);
  await page.goto(`${paged.origin}/blog/2/`);
  assert((await page.locator('a[href="/blog/3/"]').count()) > 0, 'no link to page 3');
  assert((await page.locator('a[href="/blog/"]').count()) > 0, 'no link to page 1');
  assert((await page.locator('a[href^="/blog/post-"]').count()) >= 10, 'fewer than 10 posts');
  assert(errors.length === 0, errors.join('; '));
});

await check('non-ASCII tag page lists its posts', async () => {
  const { page, errors } = await openPage(context);
  const response = await page.goto(`${site.origin}/tags/${encodeURIComponent('數學')}/`);
  assert(response?.status() === 200, `status ${String(response?.status())}`);
  assert((await page.locator('a[href="/blog/code-and-math/"]').count()) > 0, 'tagged post missing');
  assert(errors.length === 0, errors.join('; '));
});

await check('unknown path serves 404.html', async () => {
  const { page } = await openPage(context);
  const response = await page.goto(`${site.origin}/nope/`);
  assert(response?.status() === 404, `status ${String(response?.status())}`);
  assert((await page.title()).length > 0, '404 page has no title');
});

await check('RSS and sitemaps are well-formed XML', async () => {
  const { page } = await openPage(context);
  await page.goto(`${site.origin}/`);
  for (const path of ['/rss.xml', '/sitemap-index.xml', '/sitemap-0.xml']) {
    const broken = await page.evaluate(async (url: string) => {
      const xml = await (await fetch(url)).text();
      return (
        new DOMParser().parseFromString(xml, 'application/xml').querySelector('parsererror')
          ?.textContent ?? null
      );
    }, path);
    assert(broken === null, `${path}: ${String(broken)}`);
  }
});

async function search(frame: Page | FrameLocator, query: string, expected: string): Promise<void> {
  await frame.locator('pagefind-input input').fill(query);
  await frame
    .locator(`pagefind-results a[href*="${expected}"]`)
    .first()
    .waitFor({ timeout: 10_000 });
}

await check('search finds Chinese and English article text', async () => {
  const { page, errors } = await openPage(context);
  await page.goto(`${site.origin}/search/`);
  await search(page, '程式碼區塊', '/blog/code-and-math/');
  await search(page, 'mixes Chinese', '/blog/code-and-math/');
  assert(errors.length === 0, errors.join('; '));
});

async function sandboxedSearch(cors: boolean): Promise<void> {
  const target = await serve(siteDir, { cors });
  const host = await serve(siteDir, {
    html: `<!doctype html><title>studio</title><iframe sandbox="allow-scripts" src="${target.origin}/search/" style="width:900px;height:900px"></iframe>`,
  });
  const { page, errors } = await openPage(context);
  try {
    await page.goto(host.origin);
    const frame = page.frameLocator('iframe');
    const origin = await page.frames()[1]?.evaluate(() => self.origin);
    assert(origin === 'null', `frame origin is ${String(origin)}, expected opaque`);
    await frame.locator('pagefind-input input').waitFor({ timeout: 5_000 });
    await search(frame, '程式碼區塊', '/blog/code-and-math/');
    // Pagefind's zh-TW strings, not the Simplified Chinese fallback.
    assert(
      (await frame.locator('pagefind-summary').innerText()).includes('個'),
      'summary is not Traditional Chinese',
    );
    assert(errors.length === 0, errors.join('; '));
  } finally {
    await page.close();
    host.server.close();
    target.server.close();
  }
}

await check('search works in a sandbox="allow-scripts" iframe served with CORS', () =>
  sandboxedSearch(true),
);

await check(
  'search fails in a sandboxed iframe without CORS (expected; documents the requirement)',
  async () => {
    let failed = false;
    try {
      await sandboxedSearch(false);
    } catch {
      failed = true;
    }
    assert(failed, 'search unexpectedly worked without CORS');
  },
);

await check('post is readable with JavaScript disabled', async () => {
  const noScript = await browser.newContext({ javaScriptEnabled: false });
  const page = await noScript.newPage();
  await page.goto(`${site.origin}/blog/code-and-math/`);
  assert(
    (await page.locator('[class~="vibe-post-content"]').innerText()).includes(
      'This post mixes Chinese and English.',
    ),
    'body text missing',
  );
  await page.goto(`${site.origin}/search/`);
  assert((await page.locator('noscript').count()) > 0, 'no fallback for search');
  await noScript.close();
});

await browser.close();
site.server.close();
paged.server.close();
for (const result of results)
  console.log(
    `${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? ` (${String(result.ms)} ms)` : `: ${String(result.error)}`}`,
  );
process.exitCode = results.every((result) => result.ok) ? 0 : 1;

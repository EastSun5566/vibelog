// The Studio in Chromium, end to end: live edits, diagnostics, navigation, viewports, history,
// the preview sandbox, preview/production parity, AI generations (with a scripted model) and
// edit-to-preview latency.
// Usage: pnpm --filter @vibelog/app studio:smoke [--samples <n>] [--json <file>]
// The script builds the clients first.
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { parseArgs } from 'node:util';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type FauxResponseStep,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  chromium,
  type Dialog,
  type Locator,
  type Browser,
  type Frame,
  type Page,
} from '@playwright/test';
import { buildSite, closeSearch, loadBundledDesign, type AgentModel } from '@vibelog/core';
import {
  currentSequence,
  editorialRedesignSteps,
  formatPatch,
  lastToolResult,
  scriptedAgentModel,
} from '@vibelog/core/testing';
import { SITE_URL, startStudioHost, type StudioHost } from './studio-host.js';

const { values } = parseArgs({
  options: { samples: { type: 'string', default: '30' }, json: { type: 'string' } },
});
const SAMPLES = Number(values.samples);
const POST = '/blog/markdown-fidelity/';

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

// ---- The Studio page, with a record of the frame's messages for timing. ----
interface Recorded {
  sequence: number;
  path: string;
  at: number;
}
declare global {
  interface Window {
    /** What the preview showed, and how many layouts the hidden frames measured (ADR-042). */
    __vibe: { pages: Recorded[]; measured: number };
  }
}

async function openStudio(browser: Browser, host: StudioHost) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Only the Studio's own errors: the preview shows design output and is checked by the engine's
  // smoke test, and the invalid edit below answers 422 on purpose.
  page.on('console', (message) => {
    const source = message.location().url;
    if (message.type() !== 'error' || !source.startsWith(host.studioUrl)) return;
    if (source.endsWith('/changes') && message.text().includes('status of 422')) return;
    errors.push(`${source}: ${message.text()}`);
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(100_000);
    window.__vibe = { pages: [], measured: 0 };
    addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: unknown; sequence?: unknown; path?: unknown } | null;
      if (data?.type === 'vibe:measured') window.__vibe.measured += 1;
      // Not the hidden frames posts are measured in.
      const shown = document.querySelector<HTMLIFrameElement>('.studio-stage iframe');
      if (data?.type === 'vibe:page' && event.source === shown?.contentWindow)
        window.__vibe.pages.push({
          sequence: Number(data.sequence),
          path: String(data.path),
          at: performance.now(),
        });
    });
  });
  await page.goto(host.studioUrl);
  await page.waitForFunction(() => window.__vibe.pages.length > 0);
  // With generations configured, the Studio opens on the AI tab.
  assert(
    (await page.getByRole('tab', { name: 'AI' }).getAttribute('aria-selected')) === 'true',
    'the Studio did not open on the AI tab',
  );
  const preview = (): Frame => {
    const frame = page
      .frames()
      .find(
        (item) =>
          item.url().startsWith(`${host.previewOrigin}/s/`) && item.name() !== 'vibelog-fit',
      );
    if (!frame) throw new Error('no preview frame');
    return frame;
  };
  const last = () => page.evaluate(() => window.__vibe.pages.at(-1) ?? null);
  /** The design sequence the frame showed last. */
  const sequence = async () => (await last())?.sequence ?? -1;
  /** Waits for the frame to show a sequence after `after`, and returns the record. */
  const nextPage = async (after: number, path?: string): Promise<Recorded> => {
    await page.waitForFunction(
      ([sequence, route]) =>
        window.__vibe.pages.some(
          (item) => item.sequence > sequence && (route === null || item.path === route),
        ),
      [after, path ?? null] as const,
    );
    const found = await page.evaluate(
      ([sequence, route]) =>
        window.__vibe.pages.find(
          (item) => item.sequence > sequence && (route === null || item.path === route),
        ) ?? null,
      [after, path ?? null] as const,
    );
    if (!found) throw new Error('the frame did not report the new page');
    return found;
  };
  const status = () => page.locator('.studio-status').getAttribute('data-status');
  const statusText = () => page.locator('.studio-status').innerText();
  /** Appends text to the open file, as one input (one editor transaction). */
  const append = async (text: string) => {
    // With AI on, the Studio opens on the AI tab.
    await page.getByRole('tab', { name: 'Advanced' }).click();
    await page.locator('.studio-editor .cm-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(text);
  };
  const background = () =>
    preview().evaluate(() => getComputedStyle(document.body).backgroundColor);
  const go = async (path: string) => {
    const before = (await last())?.sequence ?? 0;
    await page.getByLabel('Page').fill(path);
    await page.getByLabel('Page').press('Enter');
    await page.waitForFunction(([route]) => window.__vibe.pages.at(-1)?.path === route, [
      path,
    ] as const);
    return before;
  };
  return {
    context,
    page,
    errors,
    preview,
    last,
    sequence,
    nextPage,
    status,
    statusText,
    append,
    background,
    go,
  };
}
type Studio = Awaited<ReturnType<typeof openStudio>>;

/** One valid edit: from the transaction request to the frame showing the new design. */
async function measureEdit(studio: Studio, index: number) {
  const { page } = studio;
  const color = `rgb(${String(index % 250)}, 20, 30)`;
  const before = await studio.sequence();
  const typed = await page.evaluate(() => performance.now());
  await studio.append(`\nbody { background-color: ${color}; }`);
  const shown = await studio.nextPage(before);
  const request = await page.evaluate(() => {
    const entries = performance
      .getEntriesByType('resource')
      .filter((entry) => entry.name.endsWith('/changes'));
    return entries.at(-1)?.startTime ?? Number.NaN;
  });
  const actual = await studio.background();
  assert(actual === color, `background ${actual}, expected ${color}`);
  return { transaction: shown.at - request, input: shown.at - typed };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN
  );
}
const round = (value: number) => Math.round(value * 10) / 10;

async function latency(studio: Studio, route: string, posts: number) {
  await studio.go(route);
  for (let index = 0; index < 3; index += 1) await measureEdit(studio, 200 + index); // warm-up
  const transaction: number[] = [];
  const input: number[] = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const sample = await measureEdit(studio, index);
    transaction.push(sample.transaction);
    input.push(sample.input);
  }
  return {
    posts,
    route,
    samples: SAMPLES,
    transaction: {
      p50: round(percentile(transaction, 50)),
      p95: round(percentile(transaction, 95)),
    },
    input: { p50: round(percentile(input, 50)), p95: round(percentile(input, 95)) },
  };
}

// ---- A static server for the production build, and a page to compare screenshots. ----
async function serveStatic(root: string): Promise<{ server: Server; origin: string }> {
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
  };
  const server = createServer((request, response) => {
    void (async () => {
      let file = normalize(
        join(root, decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname)),
      );
      if (file !== root && !file.startsWith(root + sep)) return void response.writeHead(403).end();
      try {
        if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
        await stat(file);
      } catch {
        return void response.writeHead(404).end();
      }
      response.writeHead(200, {
        'content-type': types[extname(file)] ?? 'application/octet-stream',
      });
      createReadStream(file).pipe(response);
    })();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
}

/** Share of pixels whose channels differ by more than 16 (of 255), compared in a canvas. */
async function pixelDifference(page: Page, a: Buffer, b: Buffer): Promise<number> {
  // Browser-side code as a string: tsx wraps named functions in a helper the page lacks.
  return (await page.evaluate(`(async () => {
    const load = async (data) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height);
    };
    const [x, y] = await Promise.all([load(${JSON.stringify(a.toString('base64'))}), load(${JSON.stringify(b.toString('base64'))})]);
    if (x.width !== y.width || x.height !== y.height) return 1;
    let different = 0;
    for (let index = 0; index < x.data.length; index += 4)
      for (let channel = 0; channel < 3; channel += 1)
        if (Math.abs(x.data[index + channel] - y.data[index + channel]) > 16) { different += 1; break; }
    return different / (x.width * x.height);
  })()`)) as number;
}

// ---- The checks. ----
const PARITY_TOLERANCE = 0.001; // at most 0.1% of pixels may differ
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
);
/** Waits until the request is aborted, like a slow model. */
const hang: FauxResponseStep = (_context, options) =>
  new Promise((resolve) => {
    const done = () => {
      resolve(fauxAssistantMessage('', { stopReason: 'aborted' }));
    };
    if (options?.signal?.aborted) done();
    else options?.signal?.addEventListener('abort', done, { once: true });
  });
// The scripted model streams at a measured pace so the run takes a moment, as a real one does.
let script = (): AgentModel =>
  scriptedAgentModel(editorialRedesignSteps(), { tokensPerSecond: 1500 });
const host = await startStudioHost({ model: () => script() });
const studio = await openStudio(browser, host);
const { page } = studio;
const parity: { route: string; viewport: string; difference: number }[] = [];
const timings: Awaited<ReturnType<typeof latency>>[] = [];
/** Generate click → first draft styles, and → the accepted change in the frame (local). */
const draftTimings: { firstDraft: number; accepted: number }[] = [];

try {
  await check('Studio opens a session and shows the preview on the other origin', async () => {
    assert((await studio.statusText()) === 'Saved', `status ${await studio.statusText()}`);
    const frame = studio.preview();
    assert(new URL(frame.url()).origin === host.previewOrigin, frame.url());
    assert((await frame.evaluate(() => origin)) === 'null', 'frame origin is not opaque');
    assert((await frame.locator('[class~="vibe-post-content"], main').count()) > 0, 'no page');
  });

  await check(
    'preview frame cannot reach cookies, storage, the Studio or other sites',
    async () => {
      const frame = studio.preview();
      // Browser-side code as a string: tsx wraps named functions in a helper the page lacks.
      const probe = (await frame.evaluate(`(async () => {
      const attempt = async (work) => {
        try { await work(); return 'allowed'; } catch (error) { return error instanceof Error ? error.name : 'error'; }
      };
      return {
        cookie: await attempt(() => document.cookie),
        storage: await attempt(() => localStorage.length),
        studio: await attempt(() => fetch(${JSON.stringify(`${host.studioUrl}api/sessions/x`)})),
        top: await attempt(() => { window.top.location.href = 'https://example.com/'; }),
      };
    })()`)) as Record<'cookie' | 'storage' | 'studio' | 'top', string>;
      assert(probe.cookie === 'SecurityError', `cookie: ${probe.cookie}`);
      assert(probe.storage === 'SecurityError', `localStorage: ${probe.storage}`);
      assert(probe.studio === 'TypeError', `fetch to the Studio: ${probe.studio}`);
      await page.waitForTimeout(300);
      assert(page.url() === host.studioUrl, `top navigated to ${page.url()} (${probe.top})`);
      const before = frame.url();
      await frame.evaluate(() => {
        const link = document.createElement('a');
        link.href = 'https://example.com/';
        link.textContent = 'out';
        document.body.append(link);
        link.click();
      });
      await page.waitForTimeout(300);
      assert(
        studio.preview().url() === before,
        `frame left the preview: ${studio.preview().url()}`,
      );
    },
  );

  await check('only the Studio origin may frame a preview', async () => {
    const other = await browser.newPage();
    const url = studio.preview().url();
    await other.route('http://127.0.0.1:1/', (route) =>
      route.fulfill({ contentType: 'text/html', body: `<iframe src="${url}"></iframe>` }),
    );
    await other.goto('http://127.0.0.1:1/');
    await other.waitForTimeout(500);
    const framed = other.frames().find((frame) => frame !== other.mainFrame());
    const text = await framed?.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    await other.close();
    assert(!text?.includes('Fixture'), 'the preview rendered inside another origin');
  });

  await check('preview matches the production build (desktop and mobile)', async () => {
    const output = await mkdtemp(join(tmpdir(), 'vibelog-parity-'));
    await buildSite({
      content: host.content,
      design: await loadBundledDesign(),
      siteUrl: SITE_URL,
      outputDir: output,
    });
    const site = await serveStatic(output);
    const [, base, sequence] = /^(.*\/s\/[^/]+)\/(\d+)\//u.exec(studio.preview().url()) ?? [];
    assert(base !== undefined && sequence !== undefined, studio.preview().url());
    try {
      for (const [viewport, width] of [
        ['desktop', 1280],
        ['mobile', 390],
      ] as const) {
        const shots = await browser.newContext({
          viewport: { width, height: 900 },
          deviceScaleFactor: 1,
        });
        const shot = async (url: string) => {
          const tab = await shots.newPage();
          await tab.goto(url, { waitUntil: 'networkidle' });
          const image = await tab.screenshot({ fullPage: true });
          await tab.close();
          return image;
        };
        for (const route of ['/', POST]) {
          const difference = await pixelDifference(
            page,
            await shot(`${base}/${sequence}${route}`),
            await shot(`${site.origin}${route}`),
          );
          parity.push({ route, viewport, difference });
          assert(difference <= PARITY_TOLERANCE, `${viewport} ${route}: ${String(difference)}`);
        }
        await shots.close();
      }
    } finally {
      site.server.close();
      await rm(output, { recursive: true, force: true });
    }
  });

  await check('a valid CSS edit updates the preview without a full build', async () => {
    const before = await studio.sequence();
    await studio.append('\nbody { background-color: rgb(250, 240, 200); }');
    await studio.nextPage(before);
    assert((await studio.background()) === 'rgb(250, 240, 200)', await studio.background());
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Unsaved changes',
    );
  });

  await check('an invalid edit shows diagnostics and leaves the preview as it was', async () => {
    const before = await studio.sequence();
    await studio.append('\nbody { background-image: url(https://example.com/x.png); }');
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.getAttribute('data-status') === 'invalid',
    );
    await page.waitForTimeout(300);
    assert((await studio.sequence()) === before, 'the preview changed');
    assert((await studio.background()) === 'rgb(250, 240, 200)', await studio.background());
    await page.getByRole('tab', { name: /Problems/u }).click();
    const listed = await page.locator('.studio-diagnostics').innerText();
    assert(listed.includes('styles/theme.css'), `diagnostics: ${listed}`);
    assert(
      (await page.locator('.studio-editor .cm-lint-marker-error').count()) > 0,
      'no gutter mark',
    );
    await page.getByRole('tab', { name: 'Advanced' }).click();
    await page.locator('.studio-editor .cm-content').click();
    await page.keyboard.press('Control+z');
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.getAttribute('data-status') === 'idle',
    );
  });

  await check('a design update keeps the scroll position', async () => {
    await studio.go(POST);
    await studio.preview().evaluate(() => {
      scrollTo(0, 400);
    });
    await page.waitForTimeout(400);
    const before = await studio.sequence();
    await studio.append('\n/* scroll */');
    await studio.nextPage(before, POST);
    await page.waitForTimeout(300);
    const y = await studio.preview().evaluate(() => scrollY);
    assert(Math.abs(y - 400) <= 2, `scrollY ${String(y)}`);
  });

  await check('links in the preview move the route; back and forward follow them', async () => {
    await studio.go('/');
    const link = studio.preview().locator('a[href*="/blog/"]:not([href$="/blog/"])').first();
    const target = new URL((await link.getAttribute('href')) ?? '', 'http://x').pathname.replace(
      /^\/s\/[^/]+\/\d+/u,
      '',
    );
    await link.click();
    await page.waitForFunction((path) => window.__vibe.pages.at(-1)?.path === path, target);
    assert((await page.getByLabel('Page').inputValue()) === target, 'route field not updated');
    await page.getByLabel('Back', { exact: true }).click();
    await page.waitForFunction(() => window.__vibe.pages.at(-1)?.path === '/');
    await page.getByLabel('Forward', { exact: true }).click();
    await page.waitForFunction((path) => window.__vibe.pages.at(-1)?.path === path, target);
    assert(page.url() === host.studioUrl, 'the Studio page itself navigated');
  });

  await check('viewport buttons resize the preview', async () => {
    for (const [name, width] of [
      ['Mobile', 390],
      ['Tablet', 820],
    ] as const) {
      await page.getByRole('button', { name }).click();
      await page.waitForTimeout(100);
      const inner = await studio.preview().evaluate(() => innerWidth);
      assert(inner === width, `${name}: ${String(inner)}`);
    }
    await page.getByRole('button', { name: 'Desktop' }).click();
  });

  await check('save, diff, undo, redo and restore', async () => {
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
    await page.getByRole('tab', { name: 'History' }).click();
    const items = page.locator('.studio-history > li');
    await page.waitForFunction(
      () => document.querySelectorAll('.studio-history > li').length === 2,
    );
    await items.first().getByRole('button', { name: 'Changes' }).click();
    const diff = await page.locator('.studio-diff').innerText();
    assert(diff.includes('+ body { background-color: rgb(250, 240, 200); }'), `diff: ${diff}`);

    const changed = async (action: () => Promise<void>, color: string) => {
      const before = await studio.sequence();
      await action();
      await studio.nextPage(before);
      assert((await studio.background()) === color, `${await studio.background()} != ${color}`);
    };
    const white = 'rgb(255, 255, 255)';
    await changed(() => page.getByRole('button', { name: 'Undo' }).click(), white);
    await changed(() => page.getByRole('button', { name: 'Redo' }).click(), 'rgb(250, 240, 200)');
    await changed(() => items.last().getByRole('button', { name: 'Restore' }).click(), white);
    await page.waitForFunction(
      () => document.querySelectorAll('.studio-history > li').length === 3,
    );
    const source = await page
      .locator('.studio-editor .cm-content')
      .innerText()
      .catch(() => '');
    assert(!source.includes('rgb(250, 240, 200)'), 'the editor still shows the old file');
  });

  const PAPER = 'rgb(246, 241, 231)';
  const WHITE = 'rgb(255, 255, 255)';
  const generate = async (prompt: string) => {
    await page.getByRole('tab', { name: 'AI' }).click();
    await page.getByLabel('Describe the design you want').fill(prompt);
    await page.getByRole('button', { name: 'Generate' }).click();
  };
  const runStatus = () => page.locator('.studio-ai-run').getAttribute('data-status');

  await check('an idea fills the prompt, ready to edit', async () => {
    await studio.go('/');
    await page.getByRole('tab', { name: 'AI' }).click();
    assert(
      (await page.locator('.studio-ai-promise').innerText()).includes(
        'always show as you wrote them',
      ),
      'the AI panel does not say it keeps the writer’s words',
    );
    const prompt = page.getByLabel('Describe the design you want');
    await prompt.fill('');
    const idea = page
      .getByRole('group', { name: 'Ideas' })
      .getByRole('button', { name: 'Minimal' });
    await idea.click();
    assert((await prompt.inputValue()).startsWith('A minimal look'), 'the idea did not fill it');
    assert(
      await prompt.evaluate((node) => node === document.activeElement),
      'the prompt is not focused',
    );
    assert((await idea.getAttribute('aria-pressed')) === 'true', 'the idea is not pressed');
    assert(await page.getByRole('button', { name: 'Generate' }).isEnabled(), 'Generate is off');
    // Another idea replaces an idea, but text the writer typed is kept.
    await page
      .getByRole('group', { name: 'Ideas' })
      .getByRole('button', { name: 'Magazine' })
      .click();
    assert((await prompt.inputValue()).startsWith('A magazine-style'), 'an idea was not replaced');
    await prompt.fill('Use my brand green');
    await idea.click();
    const kept = await prompt.inputValue();
    assert(
      kept.startsWith('Use my brand green\nA minimal look'),
      `typed text was not kept: ${kept}`,
    );
    await page
      .getByRole('group', { name: 'Ideas' })
      .getByRole('button', { name: 'Magazine' })
      .click();
    const swapped = await prompt.inputValue();
    assert(
      swapped.startsWith('Use my brand green\nA magazine-style') && !swapped.includes('minimal'),
      `the last idea was not swapped: ${swapped}`,
    );
    await prompt.fill('');
  });

  await check(
    'an edit that drops the style tokens is refused, and the AI can reconnect them',
    async () => {
      const before = await studio.sequence();
      await page.getByRole('tab', { name: 'Advanced' }).click();
      await page.locator('.studio-editor .cm-content').click();
      await page.keyboard.press('Control+a');
      await page.keyboard.insertText('body { margin: 0; }\n');
      await page.waitForFunction(
        () => document.querySelector('.studio-status')?.getAttribute('data-status') === 'invalid',
      );
      await page.waitForTimeout(300);
      assert((await studio.sequence()) === before, 'the preview changed');
      await page.getByRole('tab', { name: /Problems/u }).click();
      const listed = await page.locator('.studio-diagnostics').innerText();
      assert(listed.includes('--background'), `diagnostics: ${listed}`);
      await page.getByRole('tab', { name: 'Style' }).click();
      await page.getByRole('button', { name: 'Reconnect with AI' }).click();
      const prompt = page.getByLabel('Describe the design you want');
      assert(
        (await page.getByRole('tab', { name: 'AI' }).getAttribute('aria-selected')) === 'true',
        'the AI tab is not open',
      );
      // The prompt is filled on the render after the tab opens.
      await page.waitForFunction(
        () =>
          document
            .querySelector<HTMLTextAreaElement>('#ai-prompt')
            ?.value.startsWith('Keep the look exactly as it is') === true,
        undefined,
        { timeout: 5000 },
      );
      assert(
        await prompt.evaluate((node) => node === document.activeElement),
        'the prompt is not focused',
      );
      await prompt.fill('');
      await page.getByRole('tab', { name: 'Advanced' }).click();
      await page.locator('.studio-editor .cm-content').click();
      await page.keyboard.press('Control+z');
      await page.waitForFunction(
        () => document.querySelector('.studio-status')?.getAttribute('data-status') === 'idle',
      );
    },
  );

  await check('the AI panel shows that the model is thinking, until it writes', async () => {
    await studio.go('/');
    // About two seconds of reasoning before a short answer.
    const reasoning = 'The writer asks for a calmer page. The current palette is fine. '.repeat(6);
    script = () =>
      scriptedAgentModel(
        [fauxAssistantMessage([fauxThinking(reasoning), fauxText('Nothing needs to change.')])],
        { tokensPerSecond: 50 },
      );
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { thinkingSeen: seen });
      new MutationObserver(() => {
        const excerpt = document.querySelector('.studio-ai-thinking')?.textContent;
        if (excerpt && seen.at(-1) !== excerpt) seen.push(excerpt);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await generate('Make it calmer');
    await page.waitForSelector('.studio-ai-thinking', { timeout: 10_000 });
    const state = await page.locator('.studio-ai-state').first().innerText();
    assert(
      /^The AI is thinking before it changes the design\. \d+ s$/u.test(state),
      `state: ${state}`,
    );
    await page.waitForSelector('.studio-ai-run[data-status="completed"]', { timeout: 30_000 });
    const seen = await page.evaluate(
      () => (window as unknown as { thinkingSeen: string[] }).thinkingSeen,
    );
    assert(seen.length >= 2, `thinking updates: ${String(seen.length)}`);
    assert(
      seen.every((excerpt) => excerpt.startsWith('…') && excerpt.length <= 201),
      'excerpt',
    );
    assert(
      (await page.locator('.studio-ai-thinking').count()) === 0,
      'thinking left after the run',
    );
    assert(
      (await page.locator('.studio-ai-text').innerText()) === 'Nothing needs to change.',
      'answer',
    );
  });

  await check('a stopped AI run keeps its last valid design to keep or discard', async () => {
    await studio.go('/');
    // The palette change, then a model that never answers until it is cancelled.
    script = () => scriptedAgentModel([...editorialRedesignSteps().slice(0, 2), hang]);
    const before = await studio.sequence();
    await generate('A warm paper palette');
    await studio.nextPage(before);
    assert((await studio.background()) === PAPER, `background ${await studio.background()}`);
    assert((await runStatus()) === 'running', `run ${String(await runStatus())}`);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.waitForSelector('.studio-ai-run[data-status="cancelled"]');
    await page.getByRole('button', { name: 'Keep it' }).waitFor();
    const kept = await studio.sequence();
    await page.getByRole('button', { name: 'Discard' }).click();
    await studio.nextPage(kept);
    assert((await studio.background()) === WHITE, `background ${await studio.background()}`);
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
  });

  await check('an AI redesign updates the preview step by step, then saves it', async () => {
    script = () => scriptedAgentModel(editorialRedesignSteps(), { tokensPerSecond: 1500 });
    const before = await studio.sequence();
    // Records the changes the panel showed while the model was still writing them.
    await page.evaluate(() => {
      const seen = new Set<string>();
      Object.assign(window, { draftsSeen: seen });
      new MutationObserver(() => {
        for (const draft of document.querySelectorAll('.studio-ai-drafts details'))
          if (draft.querySelector('[data-kind="added"]'))
            seen.add(draft.querySelector('summary')?.firstChild?.textContent?.trim() ?? '');
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await generate('Redesign it as an editorial journal');
    // The palette shows while the agent still works on the structure.
    const first = await studio.nextPage(before);
    assert((await runStatus()) === 'running', `run ${String(await runStatus())}`);
    assert((await page.locator('.studio-editor[inert]').count()) === 1, 'editor not locked');
    assert(
      (await page.getByRole('button', { name: 'Save' }).isDisabled()) &&
        (await page.getByRole('button', { name: 'Undo' }).isDisabled()),
      'revision actions not locked',
    );
    const second = await studio.nextPage(first.sequence);
    await page.waitForSelector('.studio-ai-run[data-status="completed"]');
    assert(second.sequence > first.sequence, 'one preview update only');
    assert((await studio.background()) === PAPER, `background ${await studio.background()}`);
    assert((await studio.preview().locator('.masthead h1').count()) === 1, 'no editorial masthead');
    // Each step once, in order (the stream is followed once, not replayed).
    const steps = await page.locator('.studio-ai-activity > li').allInnerTexts();
    assert(
      steps.join('|') ===
        'Reading styles/theme.css|Updating styles/theme.css|Updating templates/home.liquid, styles/theme.css, manifest.json|Suggesting next steps',
      `activity: ${steps.join('|')}`,
    );
    const drafted = await page.evaluate(() =>
      [...(window as unknown as { draftsSeen: Set<string> }).draftsSeen].sort(),
    );
    assert(
      // The small manifest change may finish before the panel draws it.
      ['styles/theme.css', 'templates/home.liquid'].every((path) => drafted.includes(path)),
      `changes shown while written: ${drafted.join('|')}`,
    );
    assert((await page.locator('.studio-ai-drafts').count()) === 0, 'drafts left after the run');
    const said = await page.locator('.studio-ai-text').innerText();
    assert(
      said.split('Let me look at the current styles first.').length === 2,
      `assistant text repeated: ${said}`,
    );
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
    assert((await page.locator('.studio-editor[inert]').count()) === 0, 'editor still locked');
    // The run's own next steps replace the starting ideas; a click fills the prompt (ADR-038).
    const next = page.getByRole('group', { name: 'Next steps' });
    const offered = await next.getByRole('button').allInnerTexts();
    assert(
      offered.join('|') === 'Quieter masthead|Serif headings only|Wider lead story',
      `next steps: ${offered.join('|')}`,
    );
    assert((await page.getByRole('group', { name: 'Ideas' }).count()) === 0, 'ideas still shown');
    const prompt = page.getByLabel('Describe the design you want');
    await prompt.fill('');
    await next.getByRole('button', { name: 'Quieter masthead' }).click();
    assert(
      (await prompt.inputValue()) === 'Make the masthead smaller and less bold.',
      `prompt: ${await prompt.inputValue()}`,
    );
    assert((await runStatus()) === 'completed', 'a next step started a run');
    await prompt.fill('');
    await page.getByRole('tab', { name: 'History' }).click();
    const top = await page.locator('.studio-history > li').first().innerText();
    assert(top.includes('AI') && top.includes('editorial journal'), `history: ${top}`);
  });

  await check('a run is summed up in words; pointing at a line outlines its elements', async () => {
    await page.getByRole('tab', { name: 'AI' }).click();
    const summary = page.locator('.studio-ai-run .studio-summary > li');
    await summary.first().waitFor();
    const lines = (await summary.allInnerTexts()).map((line) => line.trim());
    // The values are those of the design, not of what the AI says about it.
    const accent = await studio
      .preview()
      .evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      );
    const links = lines.find((line) => line.startsWith('Links and highlights:')) ?? '';
    assert(links.endsWith(`→ ${accent}`), `accent ${accent}: ${lines.join(' | ')}`);
    assert(
      lines.some((line) => line.startsWith('Layout: home page changed')),
      `layout: ${lines.join(' | ')}`,
    );
    if (process.env.SMOKE_SHOTS)
      await page.screenshot({ path: join(process.env.SMOKE_SHOTS, 'summary.png') });

    const outlined = () => studio.preview().locator('[data-vibe-changed]').count();
    assert((await outlined()) === 0, 'outlined before pointing');
    const line = page.locator('.studio-ai-run .studio-summary button', {
      hasText: 'Links and highlights',
    });
    await line.hover();
    await studio.preview().waitForSelector('[data-vibe-changed]');
    const colors = await studio
      .preview()
      .evaluate(() => [
        ...new Set([...document.querySelectorAll('[data-vibe-changed]')].map((e) => e.localName)),
      ]);
    assert(colors.join() === 'a', `outlined: ${colors.join(', ')}`);
    // Links whose color another rule sets do not follow the link color.
    const others = await studio
      .preview()
      .locator(':is(.site-title, .site-nav a, .post-card-title a)[data-vibe-changed]')
      .count();
    assert(others === 0, `${String(others)} links outlined that keep their color`);
    assert(
      await studio.preview().evaluate(() => !document.documentElement.hasAttribute('style')),
      'the token probe left a style behind',
    );
    if (process.env.SMOKE_SHOTS)
      await page.screenshot({ path: join(process.env.SMOKE_SHOTS, 'highlight.png') });
    await page.getByLabel('Describe the design you want').hover();
    await studio.preview().waitForFunction(() => !document.querySelector('[data-vibe-changed]'));
  });

  await check('an element follows a token through any size, side or corner it sets', async () => {
    const properties = [
      ...['padding', 'margin'].flatMap((name) =>
        ['block-start', 'block-end', 'inline-start', 'inline-end'].map((side) => `${name}-${side}`),
      ),
      ...['top', 'right', 'bottom', 'left'].map((side) => `border-${side}-width`),
      ...['start-start', 'start-end', 'end-start', 'end-end'].map((at) => `border-${at}-radius`),
      ...['width', 'min-width', 'max-width', 'height', 'min-height', 'max-height'],
      ...['row-gap', 'column-gap', 'outline-width', 'outline-offset', 'font-size'],
    ];
    const frame = studio.preview();
    await frame.evaluate((names) => {
      const box = document.createElement('div');
      box.id = 'probe';
      const sheet = new CSSStyleSheet();
      const rules = names.map((name, index) => `#probe-${String(index)}{${name}:var(--probe)}`);
      // The last one's own rule is overridden: it does not follow the token.
      rules.push('#probe-none{width:var(--probe)}', '#probe #probe-none{width:9px}');
      sheet.replaceSync(
        `:root{--probe:24px}:where(#probe div){border:1px solid;outline:1px solid}${rules.join('')}`,
      );
      for (const id of [...names.map((_, index) => String(index)), 'none']) {
        const element = document.createElement('div');
        element.id = `probe-${id}`;
        element.textContent = 'x';
        box.append(element);
      }
      document.body.append(box);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }, properties);
    const highlight = (selectors: string[], tokens: string[]) =>
      page.evaluate(
        (message) => {
          document.querySelector('iframe')?.contentWindow?.postMessage(message, '*');
        },
        { type: 'vibe:highlight', id: 1_000_000, selectors, tokens, reveal: false },
      );
    await highlight(['#probe > div'], ['--probe']);
    await frame.waitForSelector('#probe [data-vibe-changed]');
    const followed = await frame.evaluate(() =>
      [...document.querySelectorAll('#probe [data-vibe-changed]')].map((e) => e.id),
    );
    const missed = properties.filter((_, index) => !followed.includes(`probe-${String(index)}`));
    assert(missed.length === 0, `not outlined: ${missed.join(', ')}`);
    assert(!followed.includes('probe-none'), 'outlined an element that keeps its look');
    await highlight([], []);
    await frame.waitForFunction(() => !document.querySelector('[data-vibe-changed]'));
    await frame.evaluate(() => {
      document.querySelector('#probe')?.remove();
      document.adoptedStyleSheets = document.adoptedStyleSheets.slice(0, -1);
    });
  });

  await check(
    'History tells what each version changed, and which one a restore matches',
    async () => {
      await page.getByRole('tab', { name: 'History' }).click();
      const items = page.locator('.studio-history > li');
      await items.first().locator('.studio-summary').waitFor();
      const top = await items.first().innerText();
      assert(top.includes('Links and highlights:') && top.includes('more changes'), `top: ${top}`);
      // The third version is the first one restored (see "save, diff, undo, redo and restore").
      const all = await items.allInnerTexts();
      const start = (await items.last().locator('strong').first().innerText()).trim();
      assert(
        all.some((text) => text.includes(`Same design as ${start}`)),
        `restored: ${all.join(' | ')}`,
      );
      await items.last().scrollIntoViewIfNeeded();
      await items.last().getByText('The design this blog started with.').waitFor();
      if (process.env.SMOKE_SHOTS)
        await page.screenshot({ path: join(process.env.SMOKE_SHOTS, 'history.png') });

      // The Studio opened again still tells what the AI changed in the current design.
      const again = await openStudio(browser, host);
      await again.page.getByRole('tab', { name: 'AI' }).click();
      const last = again.page.locator('.studio-ai-last');
      await last.locator('.studio-summary').waitFor();
      const text = await last.innerText();
      assert(
        text.includes('editorial journal') && text.includes('Links and highlights:'),
        `after a reload: ${text}`,
      );
      await again.context.close();
    },
  );

  await check(
    'styles show in the preview while the AI writes them, until accepted or refused',
    async () => {
      const THEME = 'styles/theme.css';
      const GREEN = 'rgb(232, 240, 232)';
      const DARK = 'rgb(16, 32, 48)';
      const write = (context: TranscriptContext, content: string) =>
        fauxAssistantMessage(
          [
            fauxText('Changing the styles.'),
            fauxToolCall('apply_changes', {
              expectedSequence: currentSequence(context),
              patch: formatPatch([{ type: 'write', path: THEME, content }]),
            }),
          ],
          { stopReason: 'toolUse' },
        );
      let original = '';
      script = () =>
        scriptedAgentModel(
          [
            editorialRedesignSteps()[0],
            (context) => {
              const read = lastToolResult(context);
              original = typeof read?.content === 'string' ? read.content : '';
              return write(
                context,
                original.replace(/--background: [^;]+;/u, '--background: #e8f0e8;'),
              );
            },
            // Valid CSS that drops the style tokens: shown while written, then refused.
            (context) =>
              write(
                context,
                `body { background: #102030; }\n${'/* a darker page */\n'.repeat(60)}`,
              ),
            fauxAssistantMessage('A soft green page.'),
          ],
          // Slow enough that the stylesheet takes a few seconds to write.
          { tokensPerSecond: 150 },
        );
      await page.evaluate(() => {
        const seen: number[] = [];
        Object.assign(window, { badgeSeen: seen });
        let shown = false;
        new MutationObserver(() => {
          const now = document.querySelector('.studio-draft-badge') !== null;
          if (now && !shown) seen.push(performance.now());
          shown = now;
        }).observe(document.body, { subtree: true, childList: true });
      });
      const badge = page.locator('.studio-draft-badge');
      /** Polls the frame until its background is `color`, while it still shows `sequence`. */
      const draftShown = async (color: string, sequence: number) => {
        const until = Date.now() + 10_000;
        while (Date.now() < until) {
          if ((await studio.background()) === color) {
            assert((await studio.sequence()) === sequence, 'the change was accepted first');
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`draft ${color} not shown; background ${await studio.background()}`);
      };
      const before = await studio.sequence();
      const started = await page.evaluate(() => performance.now());
      await generate('A soft green page');
      await badge.waitFor({ timeout: 10_000 });
      await draftShown(GREEN, before);
      const accepted = await studio.nextPage(before);
      await badge.waitFor({ state: 'detached' });
      assert((await studio.background()) === GREEN, `background ${await studio.background()}`);
      // The refused change: its draft shows, then the preview goes back.
      await badge.waitFor({ timeout: 10_000 });
      await draftShown(DARK, accepted.sequence);
      await page.waitForSelector('.studio-ai-activity > li[data-state="failed"]');
      await badge.waitFor({ state: 'detached' });
      assert((await studio.background()) === GREEN, `background ${await studio.background()}`);
      await page.waitForSelector('.studio-ai-run[data-status="completed"]');
      assert((await studio.sequence()) === accepted.sequence, 'refused change reached the preview');
      // The design never had it, so it is no problem of the writer's.
      assert((await page.getByRole('tab', { name: /Problems/u }).count()) === 0, 'a Problems tab');
      const [firstDraft] = await page.evaluate(
        () => (window as unknown as { badgeSeen: number[] }).badgeSeen,
      );
      assert(firstDraft !== undefined && firstDraft < accepted.at, 'draft after the accepted page');
      draftTimings.push({
        firstDraft: Math.round(firstDraft - started),
        accepted: Math.round(accepted.at - started),
      });
      await page.waitForFunction(
        () => document.querySelector('.studio-status')?.textContent === 'Saved',
      );
    },
  );

  await check('an error the AI finds in the design as it is stays listed', async () => {
    // Only an older design can have one, so the run's events are written here.
    const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const list = (path: string, refused: boolean) => ({
      type: 'diagnostics.updated',
      diagnostics: [{ severity: 'error', code: 'css.syntax', message: `About ${path}`, path }],
      refused,
    });
    await page.route('**/api/generations/*/events', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body:
          event({ ...list('styles/held.css', false), seq: 1 }) +
          event({ ...list('styles/refused.css', true), seq: 2 }) +
          event({ type: 'session.completed', designRevisionId: 'none', changed: false, seq: 3 }),
      }),
    );
    script = () => scriptedAgentModel([fauxAssistantMessage('Nothing needs to change.')]);
    await generate('Check the design');
    await page.waitForSelector('.studio-ai-run[data-status="completed"]');
    const problems = page.getByRole('tab', { name: 'Problems (1)' });
    await problems.click();
    const text = await page.locator('.studio-diagnostics').innerText();
    assert(text.includes('held.css') && !text.includes('refused.css'), text);
    await page.unroute('**/api/generations/*/events');
    // An accepted edit has its own list.
    const before = await studio.sequence();
    await page.getByRole('tab', { name: 'Style' }).click();
    await page.locator('.style-theme').filter({ hasText: 'Night' }).click();
    await studio.nextPage(before);
    assert((await page.getByRole('tab', { name: /Problems/u }).count()) === 0, 'still listed');
  });

  await check('the Style panel opens with the looks, the suggested one marked', async () => {
    const token = () =>
      studio
        .preview()
        .evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
        );
    await page.getByRole('tab', { name: 'Style' }).click();
    const looks = page.locator('.style-theme');
    assert((await looks.count()) === 5, `looks: ${String(await looks.count())}`);
    const suggested = looks.filter({ hasText: 'Suggested' });
    assert((await suggested.innerText()).includes('Paper'), await suggested.innerText());
    // What few writers need stays closed, and there is nothing on problems without one.
    assert(!(await page.locator('.reference').isVisible()), 'More is open');
    assert((await page.getByRole('tab', { name: /Problems/u }).count()) === 0, 'a Problems tab');
    let before = await studio.sequence();
    await suggested.click();
    await studio.nextPage(before);
    assert((await token()) === '#fbf8f3', `suggested: ${await token()}`);
    assert((await suggested.getAttribute('aria-pressed')) === 'true', 'not shown as applied');
    before = await studio.sequence();
    await looks.filter({ hasText: 'Classic' }).click();
    await studio.nextPage(before);
    assert((await token()) === '#ffffff', `classic: ${await token()}`);
  });

  await check('a knob the AI added moves its token in the preview', async () => {
    const size = () =>
      studio
        .preview()
        .evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue('--masthead-size').trim(),
        );
    await page.getByRole('tab', { name: 'Style' }).click();
    await page.locator('.style-more > summary').click();
    const slider = page.getByRole('slider', { name: 'Masthead size' });
    assert((await slider.inputValue()) === '3.6', `knob at ${await slider.inputValue()}`);
    assert((await size()) === '3.6rem', `token ${await size()}`);
    const before = await studio.sequence();
    await slider.fill('4.4');
    await studio.nextPage(before);
    assert((await size()) === '4.4rem', `moved to ${await size()}`);
    const shown = await page.locator('.style-knob output').innerText();
    assert(shown === '4.4rem', `shown ${shown}`);
  });

  // ---- Selecting an element in the preview (ADR-039). ----
  const selectButton = page.getByRole('button', { name: 'Select', exact: true });
  const card = page.locator('.studio-panel:not([hidden]) .selection');
  /** Turns pick mode on and clicks an element of the preview. */
  const pick = async (selector: string) => {
    await selectButton.click();
    assert((await selectButton.getAttribute('aria-pressed')) === 'true', 'pick mode not on');
    await studio.preview().locator(selector).first().click();
    await page.waitForFunction(
      () => document.querySelector('.selection-rules, .selection .studio-empty') !== null,
    );
  };

  await check('picking an element shows what styles it, with its own controls', async () => {
    await page.getByRole('tab', { name: 'Style' }).click();
    await pick('.masthead h1');
    assert((await selectButton.getAttribute('aria-pressed')) === 'false', 'pick mode stayed on');
    const text = await card.innerText();
    assert(text.includes('Selected: Page title'), `card: ${text}`);
    const rules = await card.locator('.selection-rules code').allTextContents();
    assert(rules.includes('.masthead h1'), `rules: ${rules.join('|')}`);
    assert(
      (await card.getByRole('button', { name: 'Typeface' }).count()) === 1,
      'no link to the typeface',
    );
    assert(
      (await studio.preview().locator('[data-vibe-pick][data-on]').count()) === 1,
      'the element is not outlined',
    );
    // The knob its rule reads, right in the card; the selection follows the reloaded page.
    const slider = card.getByRole('slider', { name: 'Masthead size' });
    const before = await studio.sequence();
    await slider.fill('4');
    await studio.nextPage(before);
    const size = await studio
      .preview()
      .evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--masthead-size').trim(),
      );
    assert(size === '4rem', `token ${size}`);
    await page.waitForFunction(
      () => document.querySelector('[data-vibe-pick]')?.isConnected !== false,
    );
    assert((await card.locator('.style-note').count()) === 0, 'element lost after the update');
    // The CSS is folded away until it is asked for.
    assert(!(await card.locator('.selection-rules').isVisible()), 'the CSS rules show at once');
    await card.getByText('CSS for this element').click();
    const line = await card.locator('.selection-open').first().innerText();
    await card.locator('.selection-open').first().click();
    assert(
      (await page.getByRole('tab', { name: 'Advanced' }).getAttribute('aria-selected')) === 'true',
      'the rule did not open the code',
    );
    assert(line.startsWith('styles/theme.css:'), `rule at ${line}`);
  });

  await check('in pick mode a link is picked, not followed; Esc ends pick mode', async () => {
    await page.getByRole('tab', { name: 'Style' }).click();
    const pages = await page.evaluate(() => window.__vibe.pages.length);
    await pick('main a[href]');
    // A post's title link reads as its heading: the link styles live under it.
    assert(/Selected: (?:Link|Heading)/u.test(await card.innerText()), await card.innerText());
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await page.evaluate(() => window.__vibe.pages.slice(-1)[0]?.path);
    assert(
      (await page.evaluate(() => window.__vibe.pages.length)) === pages && after === '/',
      `the link was followed to ${String(after)}`,
    );
    await selectButton.click();
    await studio.preview().locator('body').press('Escape');
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.studio-preview-bar button')]
          .find((button) => button.textContent?.includes('Select'))
          ?.getAttribute('aria-pressed') === 'false',
    );
  });

  await check('the frame matches rules at rest and names deep elements exactly', async () => {
    /** Posts a message to the frame as the Studio does and waits for the answer of that type. */
    const ask = (message: Record<string, unknown>, answer: string) =>
      page.evaluate(
        ([sent, type]) =>
          new Promise<Record<string, unknown>>((resolve) => {
            const frame = document.querySelector<HTMLIFrameElement>('.studio-stage iframe');
            // No named functions in here: the test runner's transform would wrap them.
            addEventListener('message', (event: MessageEvent) => {
              const data = event.data as Record<string, unknown> | null;
              if (data?.type === type && data.id === sent.id) resolve(data);
            });
            frame?.contentWindow?.postMessage(sent, '*');
          }),
        [message, answer] as const,
      );
    const matched = await ask(
      {
        type: 'vibe:match',
        id: 9001,
        target: 'body',
        selectors: ['body:hover', 'body:not(:hover)', 'body:is(:focus, :hover)', 'main'],
      },
      'vibe:matched',
    );
    assert(
      JSON.stringify(matched.direct) === '[0,1]',
      `matched at rest: ${JSON.stringify(matched)}`,
    );
    // A frame that never gets the width says so, instead of leaving the Studio to wait.
    await ask({ type: 'vibe:measure', id: 9002, width: 1 }, 'vibe:unmeasured');
    // Two identical subtrees, deeper than any short path: the pick names the second one.
    await studio.preview().evaluate(() => {
      for (let copy = 0; copy < 2; copy += 1) {
        const root = document.createElement('div');
        let node = root;
        for (let depth = 0; depth < 12; depth += 1) {
          const child = document.createElement('div');
          child.className = 'deep';
          node.append(child);
          node = child;
        }
        node.textContent = 'deep text';
        document.querySelector('main')?.prepend(root);
      }
    });
    const picked = page.evaluate(
      () =>
        new Promise<string>((resolve) => {
          addEventListener('message', (event: MessageEvent) => {
            const data = event.data as { type?: unknown; target?: unknown } | null;
            if (data?.type === 'vibe:picked') resolve(String(data.target));
          });
        }),
    );
    await selectButton.click();
    await studio.preview().locator('main > div:nth-of-type(2) .deep:not(:has(.deep))').click();
    const target = await picked;
    const same = await studio.preview().evaluate((path) => {
      const second = document.querySelectorAll('main > div')[1];
      return document.querySelector(path) === second?.querySelector('.deep:not(:has(.deep))');
    }, target);
    assert(target.startsWith('body') || target.startsWith('#'), `unanchored: ${target}`);
    assert(same, `the path names another element: ${target}`);
    await page.getByRole('button', { name: 'Clear selection' }).click();
  });

  await check('a scoped AI request names the element; changes outside it are marked', async () => {
    const THEME = 'styles/theme.css';
    let request = '';
    script = () =>
      scriptedAgentModel([
        (context) => {
          const first = context.messages.find((message) => message.role === 'user');
          request = typeof first?.content === 'string' ? first.content : '';
          return fauxAssistantMessage(
            [fauxText('Reading the styles.'), fauxToolCall('read_file', { path: THEME })],
            { stopReason: 'toolUse' },
          );
        },
        (context) => {
          const read = lastToolResult(context);
          const original = typeof read?.content === 'string' ? read.content : '';
          const content = original
            .replace('.masthead h1 { margin: 0.2em 0;', '.masthead h1 { margin: 0.4em 0;')
            .replace('.masthead-kicker { margin: 0;', '.masthead-kicker { margin: 0 0 0.5em;');
          return fauxAssistantMessage(
            [
              fauxText('Giving the title more room.'),
              fauxToolCall('apply_changes', {
                expectedSequence: currentSequence(context),
                patch: formatPatch([{ type: 'write', path: THEME, content }]),
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage('More room around the title.'),
      ]);
    await page.getByRole('tab', { name: 'Style' }).click();
    await pick('.masthead h1');
    await card.getByRole('button', { name: 'Ask AI about this element' }).click();
    const chip = await page.locator('.studio-ai-scope').innerText();
    assert(chip.includes('Only: Page title'), `chip: ${chip}`);
    await page.getByLabel('Describe the design you want').fill('More room around the title');
    await page.getByRole('button', { name: 'Generate' }).click();
    await page.waitForSelector('.studio-ai-run[data-status="completed"]');
    assert(
      request.includes('The writer selected one element') && request.includes('.masthead h1'),
      `request: ${request.slice(0, 300)}`,
    );
    await page.waitForSelector('.studio-ai-changes li[data-reach="outside"]', { timeout: 15_000 });
    const listed = await page.locator('.studio-ai-changes li').allInnerTexts();
    const of = (selector: string) => listed.find((item) => item.includes(` ${selector} `)) ?? '';
    assert(of('.masthead h1').includes('this element'), `title: ${listed.join(' | ')}`);
    assert(
      of('.masthead-kicker').includes('outside your selection'),
      `kicker: ${listed.join(' | ')}`,
    );
    await page.locator('.studio-ai-scope').getByRole('button').click();
    assert((await page.locator('.selection').count()) === 0, 'selection not cleared');
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
    await page.getByRole('tab', { name: 'Style' }).click();
  });

  await check('Shuffle changes the look', async () => {
    const look = () =>
      studio.preview().evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        return ['--background', '--accent', '--font-body']
          .map((name) => root.getPropertyValue(name).trim())
          .join(' | ');
      });
    const start = await look();
    const before = await studio.sequence();
    await page.getByRole('button', { name: 'Shuffle' }).click();
    await studio.nextPage(before);
    const shuffled = await look();
    assert(shuffled !== start, `shuffle kept ${shuffled}`);
  });

  /** Sets the accent to the page background in the Style panel: links that cannot be seen. */
  const hideLinks = async () => {
    await page.getByRole('tab', { name: 'Style' }).click();
    const background = await studio
      .preview()
      .evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
      );
    assert(/^#[0-9a-f]{6}$/u.test(background), `background ${background}`);
    const before = await studio.sequence();
    await page.locator('.style-custom-color input').fill(background);
    await studio.nextPage(before);
    return background;
  };
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((at) => {
      const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return value <= 0.040_45 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
  };
  /** The contrast of the links on the page background, as the preview has them. */
  const linkContrast = async () => {
    const [accent = '', ground = ''] = await studio.preview().evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      return [
        root.getPropertyValue('--accent').trim(),
        root.getPropertyValue('--background').trim(),
      ];
    });
    const [a, b] = [luminance(accent), luminance(ground)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const readability = page.locator('.studio-panel:not([hidden]) .readability');

  await check('the readability card measures the design and fixes it in one click', async () => {
    await hideLinks();
    const item = readability.locator('li', { hasText: 'Links on the background' });
    await item.waitFor({ timeout: 10_000 });
    assert((await item.innerText()).includes('needs 3:1'), await item.innerText());
    const before = await studio.sequence();
    await item.getByRole('button', { name: 'Fix' }).click();
    await studio.nextPage(before);
    const ratio = await linkContrast();
    assert(ratio >= 3, `link contrast after the fix: ${ratio.toFixed(2)}`);
    await readability.waitFor({ state: 'detached', timeout: 10_000 });
    // A size in a rule needs judgment: Source or the AI, no fix.
    await studio.append('\n.tiny-note { font-size: 9px; }');
    await page.getByRole('tab', { name: 'Style' }).click();
    const tiny = readability.locator('li', { hasText: 'Text size in .tiny-note' });
    await tiny.waitFor({ timeout: 10_000 });
    assert((await tiny.getByRole('button', { name: 'Fix' }).count()) === 0, 'a fix for a size');
    await tiny.getByRole('button', { name: 'Open the code' }).click();
    await page.locator('.studio-editor .cm-content').waitFor();
    await page.keyboard.press('Control+z');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
  });

  await check(
    'an AI change that hurts readability is refused; what it fixes is listed',
    async () => {
      const THEME = 'styles/theme.css';
      const background = await hideLinks();
      await page.getByRole('button', { name: 'Save' }).click();
      await page.waitForFunction(
        () => document.querySelector('.studio-status')?.textContent === 'Saved',
      );
      let request = '';
      let original = '';
      const write = (context: TranscriptContext, content: string, text: string) =>
        fauxAssistantMessage(
          [
            fauxText(text),
            fauxToolCall('apply_changes', {
              expectedSequence: currentSequence(context),
              patch: formatPatch([{ type: 'write', path: THEME, content }]),
            }),
          ],
          { stopReason: 'toolUse' },
        );
      script = () =>
        scriptedAgentModel([
          (context) => {
            const first = context.messages.find((message) => message.role === 'user');
            request = typeof first?.content === 'string' ? first.content : '';
            return fauxAssistantMessage(
              [fauxText('Reading the styles.'), fauxToolCall('read_file', { path: THEME })],
              { stopReason: 'toolUse' },
            );
          },
          (context) => {
            const read = lastToolResult(context);
            original = typeof read?.content === 'string' ? read.content : '';
            // Secondary text the color of the page: refused.
            return write(
              context,
              original.replace(/--muted:\s*[^;]+;/u, `--muted: ${background};`),
              'Quieter dates.',
            );
          },
          (context) => {
            const text = /--text:\s*([^;]+);/u.exec(original)?.[1] ?? '#000000';
            return write(
              context,
              original.replace(/--accent:\s*[^;]+;/u, `--accent: ${text};`),
              'Links you can see.',
            );
          },
          fauxAssistantMessage('Links stand out again.'),
        ]);
      await generate('Make it easier to read');
      // The run before this one also shows as completed until this one starts: wait for it.
      await page.waitForFunction(
        () =>
          document
            .querySelector('.studio-ai-text')
            ?.textContent?.includes('Links stand out again') === true,
        undefined,
        { timeout: 30_000 },
      );
      await page.waitForSelector('.studio-ai-run[data-status="completed"]', { timeout: 30_000 });
      assert(
        request.includes('Readability problems the design already has:') &&
          request.includes('--accent on --background'),
        `request: ${request.slice(0, 400)}`,
      );
      // The change that hid the dates was refused; the panel lists this run's activity.
      await page.waitForSelector('.studio-ai-activity > li[data-state="failed"]', {
        timeout: 30_000,
      });
      const summary = page.locator('.studio-ai-readability');
      await summary.waitFor({ timeout: 10_000 });
      const listed = await summary.innerText();
      assert(
        listed.includes('Readability fixed') &&
          /Links on the background: 1\.0:1 → \d+\.\d:1/u.test(listed),
        `summary: ${listed}`,
      );
      assert(!listed.includes('Secondary text'), `summary: ${listed}`);
      assert((await linkContrast()) >= 3, 'links still hidden');
      await page.waitForFunction(
        () => document.querySelector('.studio-status')?.textContent === 'Saved',
      );
      await page.getByRole('tab', { name: 'Style' }).click();
    },
  );

  await check('no errors in the Studio page', () => {
    assert(studio.errors.length === 0, studio.errors.join('; '));
    return Promise.resolve();
  });

  await page.getByRole('tab', { name: 'Advanced' }).click();
  await check(`latency: fixture blog (${String(host.content.posts.length)} posts)`, async () => {
    timings.push(await latency(studio, '/', host.content.posts.length));
    timings.push(await latency(studio, POST, host.content.posts.length));
  });
} finally {
  await studio.context.close();
  await host.close();
}

// ---- Posts that do not fit the design (ADR-042). ----
const LONG = 'configuration'.repeat(9);
const fitHost = await startStudioHost({
  articles: {
    'long-words': {
      title: 'Long words',
      markdown: `## ${LONG}\n\nSee https://example.com/${LONG} and \`${LONG}\` here.\n\n## End`,
    },
    guide: {
      title: 'Guide',
      markdown: Array.from({ length: 45 }, (_, i) => `## Part ${String(i + 1)}\n\nText.`).join(
        '\n\n',
      ),
    },
    prices: {
      title: 'Prices',
      markdown: ['Product name', '---', 'Text in cell']
        .map((cell) => `|${`${cell}|`.repeat(9)}`)
        .join('\n'),
    },
    setup: {
      title: 'Setup',
      markdown: `\`\`\`ts\n${`const value = '${'x'.repeat(110)}';\n`.repeat(4)}\`\`\``,
    },
  },
});
try {
  const fit = await openStudio(browser, fitHost);
  const bar = fit.page.locator('.studio-fit');
  const barSays = (code: string) =>
    fit.page.locator(`.studio-fit[data-code="${code}"]`).waitFor({ timeout: 30_000 });
  const listHeight = () =>
    fit
      .preview()
      .evaluate(() => document.querySelector('.vibe-toc')?.getBoundingClientRect().height ?? 0);
  const shoot = async (name: string) => {
    if (process.env.SMOKE_SHOTS)
      await fit.page.screenshot({ path: join(process.env.SMOKE_SHOTS, `${name}.png`) });
  };

  await check('long words, addresses and code names do not widen a page', async () => {
    await fit.go('/blog/long-words/');
    for (const size of ['Mobile', 'Desktop']) {
      await fit.page.getByRole('button', { name: size, exact: true }).click();
      const over = await fit
        .preview()
        .evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
      assert(over === 0, `${size}: ${String(over)}px too wide`);
    }
  });

  await check('a post that does not fit gets a measured fix to preview and discard', async () => {
    await barSays('contents');
    const text = await bar.innerText();
    assert(text.includes('“Guide”') && text.includes('screens before the text'), text);
    assert(text.includes('1 of 3'), text);
    await shoot('fit-1-suggestion');
    const before = await fit.sequence();
    await bar.getByRole('button', { name: 'Preview a fix' }).click();
    await fit.page.waitForFunction(() => window.__vibe.pages.at(-1)?.path === '/blog/guide/');
    await bar.getByRole('button', { name: 'Keep' }).waitFor();
    await fit.page.waitForTimeout(300);
    const fixed = await listHeight();
    assert((await fit.preview().evaluate(() => innerWidth)) === 390, 'not at the phone size');
    assert(fixed > 0 && fixed < 500, `list with the fix: ${String(fixed)}px`);
    // Measured at a phone's 844px, which the preview here is not tall enough for.
    assert((await bar.innerText()).includes('→ 338px'), await bar.innerText());
    assert((await fit.sequence()) === before, 'previewing edited the design');
    assert((await fit.statusText()) === 'Saved', await fit.statusText());
    await shoot('fit-2-preview');
    await bar.getByRole('button', { name: 'Discard' }).click();
    await fit.page.waitForTimeout(300);
    const restored = await listHeight();
    assert(restored > 844, `list after Discard: ${String(restored)}px`);
  });

  await check('keeping a fix is an ordinary edit, and the next suggestion follows', async () => {
    const before = await fit.sequence();
    await bar.getByRole('button', { name: 'Preview a fix' }).click();
    await bar.getByRole('button', { name: 'Keep' }).click();
    await fit.nextPage(before);
    assert((await listHeight()) < 500, 'the fix is not in the design');
    assert((await fit.statusText()) !== 'Saved', 'no unsaved edit');
    await barSays('table');
    const measured = await fit.page.evaluate(() => window.__vibe.measured);
    // Measured again with the edit: the contents list no longer comes up.
    await fit.page.waitForFunction((count) => window.__vibe.measured >= count + 12, measured);
    await barSays('table');
    await fit.page.getByRole('button', { name: 'Save', exact: true }).click();
    await fit.page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
  });

  await check('a dismissed suggestion stays away after a reload, until asked for', async () => {
    await bar.getByRole('button', { name: 'Not now' }).click();
    await barSays('code');
    await fit.page.reload();
    await barSays('code');
    await fit.page.getByRole('tab', { name: 'Style' }).click();
    await fit.page.getByRole('button', { name: 'Show dismissed suggestions' }).click();
    await barSays('table');
  });

  await check('without a fix that works, the AI gets the measurement', async () => {
    const before = await fit.sequence();
    await fit.append('\n.vibe-post-content p { min-width: 700px; }');
    await fit.nextPage(before);
    await barSays('page');
    assert((await bar.getByRole('button', { name: 'Preview a fix' }).count()) === 0, 'has a fix');
    await bar.getByRole('button', { name: 'Ask AI' }).click();
    // The prompt is filled on the render after the tab opens.
    await fit.page.waitForFunction(
      () => document.querySelector<HTMLTextAreaElement>('#ai-prompt')?.value !== '',
      undefined,
      { timeout: 5000 },
    );
    const prompt = await fit.page.getByLabel('Describe the design you want').inputValue();
    assert(
      /390px wide screen, the post \/blog\/[\w-]+\/ is \d[\d,]*px wider/u.test(prompt) &&
        prompt.includes('sticks out the most is p'),
      prompt,
    );
  });

  await check('no errors in the Studio page with suggestions', () => {
    assert(fit.errors.length === 0, fit.errors.join('; '));
    return Promise.resolve();
  });
  await fit.context.close();
} finally {
  await fitHost.close();
}

const plainHost = await startStudioHost({
  articles: {
    hello: { title: 'Hello', markdown: '## Hi\n\nA short post.\n\n```ts\nlet a = 1;\n```' },
  },
});
try {
  const plain = await openStudio(browser, plainHost);
  await check('a blog whose posts fit gets no suggestion', async () => {
    await plain.page.waitForFunction(() => window.__vibe.measured >= 2);
    await plain.page.waitForTimeout(500);
    assert((await plain.page.locator('.studio-fit').count()) === 0, 'a suggestion shows');
    assert((await plain.page.locator('.studio-fit-frame').count()) === 0, 'a frame was left');
  });
  await plain.context.close();
} finally {
  await plainHost.close();
}

// ---- Colors from a screenshot (ADR-043). ----
const PALETTES = {
  paper: { ground: '#fbf8f3', card: '#f1eadf', text: '#1f1d1a', link: '#c2410c' },
  night: { ground: '#16181d', card: '#1f232a', text: '#e6e8eb', link: '#7cc4fa' },
  // A yellow that cannot be read on white: the look needs a darker one.
  yellow: { ground: '#ffffff', card: '#f4f4f5', text: '#18181b', link: '#ffcc00' },
};
const referenceHost = await startStudioHost({
  articles: { hello: { title: 'Hello', markdown: '## Hi\n\nA [link](https://example.com).' } },
});
try {
  const shots = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const shoot = async ({ ground, card, text, link }: (typeof PALETTES)['paper']) => {
    await shots.setContent(`<style>body{margin:0;background:${ground};color:${text};font:18px/1.6 Georgia,serif}
main{max-width:720px;margin:auto;padding:40px}a{color:${link}}b{display:inline-block;padding:10px 24px;background:${link}}aside{padding:20px;background:${card}}</style>
<main><h1>A title</h1><b>Go</b>${'<p>Some words with <a href="#">a link inside</a> and more text that goes on for a while, enough to wrap over lines.</p>'.repeat(4)}<aside>Card</aside></main>`);
    return shots.screenshot();
  };
  const [paper, night, yellow] = [
    await shoot(PALETTES.paper),
    await shoot(PALETTES.night),
    await shoot(PALETTES.yellow),
  ];
  const reference = await openStudio(browser, referenceHost);
  const section = reference.page.locator('.reference');
  const input = section.locator('input[type="file"]');
  const png = (buffer: Buffer) => ({ name: 'site.png', mimeType: 'image/png', buffer });
  const found = (label: string, color: string) =>
    section.getByRole('radio', { name: `${label} ${color}` }).and(section.locator(':checked'));
  const tokens = () =>
    reference.preview().evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      return ['--background', '--surface', '--text', '--accent', 'color-scheme']
        .map((name) => root.getPropertyValue(name).trim())
        .join(' ');
    });
  /** Gives the picture to the page as a paste or a drop does. */
  const hand = (type: 'paste' | 'drop', buffer: Buffer) =>
    reference.page.evaluate(
      ([kind, data]) => {
        const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], 'site.png', { type: 'image/png' }));
        const target = document.querySelector('.reference');
        target?.dispatchEvent(
          kind === 'paste'
            ? new ClipboardEvent('paste', {
                clipboardData: transfer,
                bubbles: true,
                cancelable: true,
              })
            : new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }),
        );
      },
      [type, buffer.toString('base64')] as const,
    );
  const picture = async (name: string) => {
    if (process.env.SMOKE_SHOTS)
      await reference.page.screenshot({ path: join(process.env.SMOKE_SHOTS, `${name}.png`) });
  };

  await check('a screenshot gives its colors without a request or an edit', async () => {
    await reference.page.getByRole('tab', { name: 'Style' }).click();
    // The hidden layout checks (ADR-042) end first: they are requests of their own.
    await reference.page.waitForFunction(() => window.__vibe.measured >= 2);
    await reference.page.waitForTimeout(500);
    const requests: string[] = [];
    const note = (request: { url: () => string }) => requests.push(request.url());
    reference.page.on('request', note);
    const before = [await reference.sequence(), await tokens()].join();
    await reference.page.locator('.style-more > summary').click();
    await input.setInputFiles(png(paper));
    await found('Links', PALETTES.paper.link).waitFor({ state: 'attached' });
    await found('Background', PALETTES.paper.ground).waitFor({ state: 'attached' });
    await found('Text', PALETTES.paper.text).waitFor({ state: 'attached' });
    await reference.page.waitForTimeout(500);
    reference.page.off('request', note);
    assert(requests.length === 0, `sent ${requests.join(', ')}`);
    assert([await reference.sequence(), await tokens()].join() === before, 'the design changed');
    await section.scrollIntoViewIfNeeded();
    await picture('reference-1-found');
  });

  await check('using the colors is one edit; saved, Undo takes it back', async () => {
    const start = await tokens();
    let before = await reference.sequence();
    await section.getByRole('button', { name: 'Use these colors' }).click();
    await reference.nextPage(before);
    const { ground, card, text, link } = PALETTES.paper;
    assert((await tokens()) === `${ground} ${card} ${text} ${link} light`, await tokens());
    assert((await reference.statusText()) !== 'Saved', 'no unsaved edit');
    await section.getByRole('button', { name: 'In use' }).waitFor();
    await picture('reference-2-used');
    // Undo goes back to the version saved before.
    await reference.page.getByRole('button', { name: 'Save', exact: true }).click();
    await reference.page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
    before = await reference.sequence();
    await reference.page.getByRole('button', { name: 'Undo', exact: true }).click();
    await reference.nextPage(before);
    assert((await tokens()) === start, `after Undo: ${await tokens()}`);
  });

  await check('a picture can be pasted or dropped, and another color picked', async () => {
    // A pasted picture opens the section it is read in.
    await reference.page.locator('.style-more > summary').click();
    assert(!(await section.isVisible()), 'More did not close');
    await hand('paste', night);
    await found('Links', PALETTES.night.link).waitFor({ state: 'attached' });
    await section.waitFor();
    await hand('drop', yellow);
    await found('Links', PALETTES.yellow.link).waitFor({ state: 'attached' });
    const says = await section.innerText();
    assert(says.includes('Links changed from #ffcc00 to #'), says);
    await picture('reference-3-adjusted');
    // The design's own link color is offered too.
    const own = section.getByRole('radio', { name: 'Links #075985' });
    await own.check();
    assert(!(await section.innerText()).includes('changed from'), 'still adjusted');
    const before = await reference.sequence();
    await section.getByRole('button', { name: 'Use these colors' }).click();
    await reference.nextPage(before);
    assert((await tokens()).includes('#ffffff #f4f4f5 #18181b #075985'), await tokens());
    await section.getByRole('button', { name: 'Clear' }).click();
    assert((await section.getByRole('radio').count()) === 0, 'not cleared');
  });

  await check('what is not a picture is refused in words, and text still pastes', async () => {
    const status = section.locator('.reference-status');
    await input.setInputFiles({
      name: 'a.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    });
    await status.filter({ hasText: 'Choose a PNG' }).waitFor();
    await input.setInputFiles(png(Buffer.from('not a picture')));
    await status.filter({ hasText: 'could not be read' }).waitFor();
    await reference.page.getByRole('tab', { name: 'Advanced' }).click();
    await hand('paste', paper);
    await reference.page.waitForTimeout(500);
    assert((await section.getByRole('radio').count()) === 0, 'read while another tab shows');
    assert(reference.errors.length === 0, reference.errors.join('; '));
  });
  // ---- Publishing, and the Studio on a phone (ADR-046). ----
  await check('Undo and Redo go one edit at a time, without a question', async () => {
    const { page } = reference;
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    const redo = page.getByRole('button', { name: 'Redo', exact: true });
    const act = async (action: () => Promise<void>) => {
      const before = await reference.sequence();
      await action();
      await reference.nextPage(before);
      return tokens();
    };
    const save = page.getByRole('button', { name: 'Save', exact: true });
    if (await save.isEnabled()) await save.click();
    await page.waitForFunction(
      () => document.querySelector('.studio-status')?.textContent === 'Saved',
    );
    await page.getByRole('tab', { name: 'Style' }).click();
    const questions: string[] = [];
    const onDialog = (question: Dialog) => {
      questions.push(question.message());
      void question.dismiss();
    };
    page.on('dialog', onDialog);
    const look = (name: string) => () =>
      page.locator('.style-theme').filter({ hasText: name }).click();
    const looks = [await tokens()];
    for (const name of ['Forest', 'Night', 'Terminal']) looks.push(await act(look(name)));
    assert(new Set(looks).size === 4, `looks: ${looks.join(' | ')}`);
    const click = (button: Locator) => () => button.click();
    for (const index of [2, 1, 0]) {
      const now = await act(click(undo));
      assert(now === looks[index], `undo to ${String(index)}: ${now}`);
    }
    assert((await reference.statusText()) === 'Saved', 'not back at the saved design');
    for (const index of [1, 2]) {
      const now = await act(click(redo));
      assert(now === looks[index], `redo to ${String(index)}: ${now}`);
    }
    await act(look('Paper'));
    assert(await redo.isDisabled(), 'Redo is still offered after a new edit');
    assert((await act(click(undo))) === looks[2], 'the new edit was not one step');

    // Typing is a step at each pause, and the editor shows what Undo brings back.
    await page.getByRole('tab', { name: 'Advanced' }).click();
    await page.getByLabel('File').selectOption('styles/theme.css');
    const editor = page.locator('.studio-editor .cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    const typed = await act(async () => {
      await page.keyboard.type('\n:root { --background: #abcdef; }', { delay: 5 });
    });
    assert(typed !== looks[2], 'typing changed nothing');
    assert((await act(click(undo))) === looks[2], 'typing was not one step');
    assert(!(await editor.innerText()).includes('#abcdef'), 'the editor kept the typed text');
    await page.getByRole('tab', { name: 'Style' }).click();
    for (const index of [1, 0])
      assert((await act(click(undo))) === looks[index], 'undo to the end');
    page.off('dialog', onDialog);
    assert(questions.length === 0, `asked: ${questions.join(', ')}`);
  });

  await check('Publish says what goes live, saves first and ends at the live site', async () => {
    const { page } = reference;
    await page.getByRole('tab', { name: 'Style' }).click();
    const before = await reference.sequence();
    await page.getByRole('button', { name: 'Forest' }).click();
    await reference.nextPage(before);
    await page.locator('.studio-status', { hasText: 'Unsaved changes' }).waitFor();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const now = dialog.getByRole('button', { name: 'Publish now' });
    await now.waitFor();
    const says = await dialog.innerText();
    assert(says.includes('become public at writer.example.com'), says);
    assert(says.includes('Your changes are saved first.'), says);
    // Closing publishes nothing.
    await page.keyboard.press('Escape');
    assert((await reference.statusText()) === 'Unsaved changes', 'Esc saved the design');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await now.click();
    await dialog.getByRole('heading', { name: 'Your blog is live' }).waitFor();
    const link = dialog.getByRole('link', { name: 'View live site' });
    assert((await link.getAttribute('href')) === SITE_URL, 'no link to the live site');
    await dialog.getByRole('button', { name: 'Close' }).click();
    assert((await reference.statusText()) === 'Saved', 'the design was not saved');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Everything is live' }).waitFor();
    assert((await now.count()) === 0, 'offers to publish the same draft again');
    await dialog.getByRole('button', { name: 'Close' }).click();
  });

  await check('on a phone the preview has the screen and the controls open below it', async () => {
    const { page } = reference;
    const stage = page.locator('.studio-stage');
    for (const [width, height] of [
      [390, 844],
      [320, 640],
    ] as const) {
      await page.setViewportSize({ width, height });
      const toggle = page.locator('.studio-sheet-toggle');
      if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click();
      const closed = await stage.boundingBox();
      assert(
        closed?.width === width && closed.height > height * 0.7,
        `the preview is ${JSON.stringify(closed)} at ${String(width)}px`,
      );
      const panels = page.locator('.studio-panel:visible');
      assert((await panels.count()) === 0, 'a panel shows while the sheet is closed');
      for (const name of ['AI', 'Style', 'History', 'Advanced']) {
        await page.getByRole('tab', { name }).click();
        assert((await panels.count()) === 1, `${name} did not open the sheet`);
        const open = await stage.boundingBox();
        assert((open?.height ?? 0) > height * 0.2, `${name} covers the preview`);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth);
        assert(wide <= width, `${name} is ${String(wide)}px wide at ${String(width)}px`);
      }
      for (const name of ['Undo', 'Save', 'Publish']) {
        const box = await page.getByRole('button', { name, exact: true }).boundingBox();
        assert(
          box !== null && box.x >= 0 && box.x + box.width <= width,
          `${name} is off the screen`,
        );
      }
      // Choosing the open tab again gives the screen back; picking an element opens the sheet.
      await page.getByRole('tab', { name: 'Advanced' }).click();
      assert((await panels.count()) === 0, 'the open tab did not close the sheet');
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      await reference.preview().locator('h1').first().click();
      await page.locator('.studio-panel:visible .selection').waitFor();
      await page.getByRole('button', { name: 'Clear selection' }).first().click();
    }
    assert(reference.errors.length === 0, reference.errors.join('; '));
  });
  await reference.context.close();
  await shots.close();
} finally {
  await referenceHost.close();
}

const large = await startStudioHost({ posts: 1000 });
try {
  const big = await openStudio(browser, large);
  await check('latency: 1,000 synthetic posts', async () => {
    timings.push(await latency(big, '/', large.content.posts.length));
    timings.push(
      await latency(big, large.content.posts[0]?.path ?? '/', large.content.posts.length),
    );
  });
  await big.context.close();
} finally {
  await large.close();
  await browser.close();
  await closeSearch();
}

for (const result of results)
  console.log(
    `${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.ms === undefined ? '' : ` (${String(result.ms)} ms)`}${result.error ? `: ${result.error}` : ''}`,
  );
console.log('\nparity (share of differing pixels):');
for (const item of parity)
  console.log(`  ${item.viewport} ${item.route}: ${(item.difference * 100).toFixed(3)}%`);
console.log('\nedit → visible preview (ms):');
for (const item of timings)
  console.log(
    `  ${String(item.posts)} posts ${item.route}: transaction p50 ${String(item.transaction.p50)} p95 ${String(item.transaction.p95)}; after typing p50 ${String(item.input.p50)} p95 ${String(item.input.p95)} (n=${String(item.samples)})`,
  );
for (const draftTiming of draftTimings)
  console.log(
    `\nAI styles (scripted model, 150 tokens/s): first draft ${String(draftTiming.firstDraft)} ms, accepted change ${String(draftTiming.accepted)} ms after Generate`,
  );
if (values.json)
  await writeFile(values.json, JSON.stringify({ results, parity, timings, draftTimings }, null, 2));
if (results.some((result) => !result.ok)) process.exitCode = 1;

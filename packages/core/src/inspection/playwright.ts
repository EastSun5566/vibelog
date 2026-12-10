import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { chromium, type Browser, type BrowserContext, type Route } from 'playwright-core';
import type { PreviewResponse, PreviewSource } from '../preview/session.js';
import { CONTENT_SECURITY_POLICY } from '../renderer/head.js';
import type { Diagnostic } from '../shared/diagnostics.js';
import { PAGE_CHECKS, RUN_AXE, type AxeViolation, type PageCheck } from './checks.js';
import type {
  InspectedPage,
  InspectionResult,
  InspectPreviewInput,
  Inspector,
  Screenshot,
  Viewport,
} from './types.js';

/** A host that cannot resolve: every request to it is answered by the route handler. */
const ORIGIN = 'https://inspection.vibelog.invalid';
const BASE = '/p';
/** Where any request the handler does not answer would go: nothing listens there. */
const DEAD_PROXY = 'http://127.0.0.1:9';

export interface PlaywrightInspectorOptions {
  /** A Chromium binary; Playwright's own when omitted. */
  executablePath?: string;
  /** Pages open at once, over all inspections. */
  concurrency?: number;
  /** Limit for loading one page and running its checks. */
  pageTimeoutMs?: number;
  /** Most routes × viewports in one inspection. */
  maxPages?: number;
}

/** Limits how many pages are open at once. */
function semaphore(size: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= size) await new Promise<void>((resume) => waiting.push(resume));
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

const aborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
};

function fulfill(route: Route, response: PreviewResponse) {
  const policy = `${CONTENT_SECURITY_POLICY}; sandbox allow-scripts`;
  switch (response.kind) {
    case 'page':
      return route.fulfill({
        status: response.status,
        contentType: 'text/html; charset=utf-8',
        headers: { 'Content-Security-Policy': policy },
        body: response.html,
      });
    case 'asset':
      return route.fulfill({
        status: 200,
        contentType: response.contentType,
        headers: { 'Content-Security-Policy': policy },
        body: typeof response.body === 'string' ? response.body : Buffer.from(response.body),
      });
    case 'error':
      return route.fulfill({
        status: 500,
        contentType: 'text/plain; charset=utf-8',
        body: response.diagnostics.map((item) => item.message).join('\n'),
      });
    case 'gone':
    case 'not-found':
      return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
  }
}

/**
 * Answers images from other hosts (the writer's content may use them) without the network: a
 * neutral 4:3 picture keeps the layout realistic, and nothing leaves the browser.
 */
const PLACEHOLDER_IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900"><rect width="1200" height="900" fill="#c8c8c8"/></svg>`;

const axeSeverity = (impact: AxeViolation['impact']): Diagnostic['severity'] =>
  impact === 'critical' || impact === 'serious' ? 'error' : 'warning';

/**
 * Browser inspection with Playwright and Chromium (spec §17, §21 "Inspection security"):
 * - every request is answered from the preview source by a route handler, or refused; the
 *   browser's proxy points at a closed port, so nothing reaches the network even if a request
 *   slipped past the handler (infrastructure egress rules are still needed in production);
 * - one browser context per page, closed afterwards; service workers and downloads blocked;
 * - bounded page concurrency and a hard time limit per page; an abort ends every page at once.
 */
export function createPlaywrightInspector(options: PlaywrightInspectorOptions = {}): Inspector {
  const limit = semaphore(options.concurrency ?? 2);
  const pageTimeout = options.pageTimeoutMs ?? 15_000;
  const maxPages = options.maxPages ?? 12;
  let browser: Promise<Browser> | null = null;
  const launch = () => {
    browser ??= chromium
      .launch({
        headless: true,
        ...(options.executablePath ? { executablePath: options.executablePath } : {}),
        proxy: { server: DEAD_PROXY, bypass: '<-loopback>' },
        args: ['--disable-extensions', '--disable-sync', '--no-first-run', '--mute-audio'],
      })
      .then((launched) => {
        launched.on('disconnected', () => {
          browser = null;
        });
        return launched;
      });
    browser.catch(() => {
      browser = null;
    });
    return browser;
  };
  let axeSource: Promise<string> | null = null;
  const axe = () => {
    axeSource ??= readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
    return axeSource;
  };

  const inspectPage = async (
    source: PreviewSource,
    route: string,
    viewport: Viewport,
    screenshot: boolean,
    blocked: Set<string>,
    signal?: AbortSignal,
  ): Promise<{ page: InspectedPage; screenshot: Screenshot | null }> => {
    const started = performance.now();
    const context: BrowserContext = await (
      await launch()
    ).newContext({
      viewport,
      deviceScaleFactor: 1,
      isMobile: viewport.width < 600,
      hasTouch: viewport.width < 600,
      acceptDownloads: false,
      reducedMotion: 'reduce',
      javaScriptEnabled: true,
    });
    // Closing a context while Playwright waits on it (say, in `newPage`) can leave that call
    // pending for good, and `evaluate` has no time limit: the page's work races an abort and a
    // hard deadline, so a page always gives its slot back.
    const stop: { reject: (error: Error) => void } = { reject: () => undefined };
    const stopped = new Promise<never>((_resolve, reject) => {
      stop.reject = reject;
    });
    stopped.catch(() => undefined);
    const halt = () => {
      stop.reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal?.addEventListener('abort', halt, { once: true });
    if (signal?.aborted) halt();
    const deadline = setTimeout(() => {
      stop.reject(new Error(`Inspecting ${route} took longer than ${String(pageTimeout * 2)} ms`));
    }, pageTimeout * 2);
    const work = (async () => {
      const diagnostics: Diagnostic[] = [];
      const where = `${String(viewport.width)}px`;
      const add = (item: Omit<Diagnostic, 'route'>) => {
        diagnostics.push({ ...item, route, message: `${item.message} (${where})` });
      };
      await context.route('**/*', async (request) => {
        const url = new URL(request.request().url());
        if (url.origin !== ORIGIN || !url.pathname.startsWith(`${BASE}/`)) {
          blocked.add(url.href.slice(0, 200));
          if (request.request().resourceType() === 'image')
            await request.fulfill({ contentType: 'image/svg+xml', body: PLACEHOLDER_IMAGE });
          else await request.abort('blockedbyclient');
          return;
        }
        try {
          await fulfill(request, await source.serve(url.pathname.slice(BASE.length), BASE));
        } catch {
          await request.abort('failed').catch(() => undefined);
        }
      });
      await context.routeWebSocket(/.*/u, (socket) => {
        blocked.add(socket.url().slice(0, 200));
        void socket.close();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(pageTimeout);
      const consoleErrors: string[] = [];
      page.on('console', (message) => {
        // Refused requests are reported as `blockedRequests`, not as the design's errors.
        if (message.type() === 'error' && !message.text().includes('ERR_BLOCKED_BY_CLIENT'))
          consoleErrors.push(message.text());
      });
      page.on('pageerror', (error) => consoleErrors.push(error.message));
      const response = await page.goto(`${ORIGIN}${BASE}${route}`, {
        waitUntil: 'load',
        timeout: pageTimeout,
      });
      const status = response?.status() ?? 0;
      await page.evaluate('document.fonts.ready.then(() => true)');
      if (await page.locator('.vibe-search').count())
        await page.waitForSelector('.vibe-search input', { timeout: 3000 }).catch(() => {
          add({
            severity: 'error',
            code: 'inspect.search-not-working',
            message: 'The search box did not load',
          });
        });
      aborted(signal);

      // Routes come from the route manifest, so each one must render (404.html included).
      if (status !== 200)
        add({
          severity: 'error',
          code: 'inspect.http-status',
          message: `The page answered ${String(status)} instead of 200`,
        });
      const check = (await page.evaluate(PAGE_CHECKS)) as PageCheck;
      for (const finding of check.findings) add(finding);

      await page.evaluate(`(() => { ${await axe()}\n })()`);
      const violations = (await page.evaluate(RUN_AXE)) as AxeViolation[];
      for (const violation of violations)
        add({
          severity: axeSeverity(violation.impact),
          code: `a11y.${violation.id}`,
          message: `${violation.help}: ${String(violation.count)} element${violation.count === 1 ? '' : 's'}, e.g. ${violation.nodes[0]?.target ?? '?'}`,
          excerpt: violation.nodes.map((node) => `${node.target}: ${node.summary}`).join('\n'),
        });
      for (const text of consoleErrors.slice(0, 5))
        add({
          severity: 'error',
          code: 'inspect.console-error',
          message: `Console error: ${text.slice(0, 300)}`,
        });

      let shot: Screenshot | null = null;
      if (screenshot) {
        const image = await page.screenshot({ type: 'jpeg', quality: 70, fullPage: false });
        shot = {
          id: randomUUID(),
          route,
          viewport,
          mimeType: 'image/jpeg',
          data: image.toString('base64'),
          bytes: image.length,
        };
      }
      return {
        page: {
          route,
          viewport,
          status,
          metrics: check.metrics,
          diagnostics,
          durationMs: Math.round(performance.now() - started),
        },
        screenshot: shot,
      };
    })();
    work.catch(() => undefined);
    try {
      return await Promise.race([work, stopped]);
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', halt);
      const closing = context.close().catch(() => undefined);
      await Promise.race([closing, new Promise((resume) => setTimeout(resume, 5000))]);
    }
  };

  return {
    async inspect(source: PreviewSource, input: InspectPreviewInput, { signal } = {}) {
      const started = performance.now();
      const combinations = input.routes
        .flatMap((route) => input.viewports.map((viewport) => ({ route, viewport })))
        .slice(0, maxPages);
      let screenshots = input.screenshots ?? 0;
      const blocked = new Set<string>();
      const results = await Promise.all(
        combinations.map(({ route, viewport }) => {
          const take = screenshots > 0;
          if (take) screenshots -= 1;
          return limit(() => {
            aborted(signal);
            return inspectPage(source, route, viewport, take, blocked, signal);
          });
        }),
      );
      aborted(signal);
      const pages = results.map((result) => result.page);
      return {
        previewRevision: source.hash,
        sequence: source.sequence,
        diagnostics: pages.flatMap((page) => page.diagnostics),
        pages,
        screenshots: results.flatMap((result) => (result.screenshot ? [result.screenshot] : [])),
        blockedRequests: [...blocked],
        durationMs: Math.round(performance.now() - started),
      } satisfies InspectionResult;
    },
    async close() {
      const current = browser;
      browser = null;
      if (current) await (await current.catch(() => null))?.close();
    },
  };
}

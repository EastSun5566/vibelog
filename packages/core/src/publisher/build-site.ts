import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ContentSnapshot } from '../content/types.js';
import type { DesignWorkspace } from '../design/workspace.js';
import { PLATFORM_CSS, PLATFORM_CSS_PATH, SYNTAX_CSS_PATH } from '../renderer/platform-css.js';
import { createRenderer, type Renderer } from '../renderer/renderer.js';
import { routeOutputPath } from '../routes/manifest.js';
import { DiagnosticError, type Diagnostic } from '../shared/diagnostics.js';
import {
  markdownExportPath,
  renderLlmsTxt,
  renderMarkdownExport,
  renderRobots,
  renderRss,
  renderSitemaps,
} from './feeds.js';
import { writeSearchIndex } from './search.js';

export interface BuildSiteInput {
  content: ContentSnapshot;
  design: DesignWorkspace;
  siteUrl: string;
  /** An empty or missing directory; the caller uploads it as one immutable artifact. */
  outputDir: string;
  /** Pages rendered at the same time. */
  concurrency?: number;
  /** Skip Pagefind, e.g. when a cached index for the same content is copied in. */
  search?: boolean;
  /** Renders the pages; by default a process-isolated renderer is created and closed. */
  renderer?: Renderer;
}

export interface BuildSiteResult {
  files: string[];
  pages: number;
  /** The design's stylesheet in the release, e.g. `/assets/theme-0123abcd.css`. */
  designCssPath: string;
  warnings: Diagnostic[];
  timings: Record<'render' | 'files' | 'search', number>;
}

function safeOutputPath(root: string, path: string): string {
  const target = resolve(root, path);
  const fromRoot = relative(root, target);
  if (!fromRoot || fromRoot.startsWith(`..${sep}`) || fromRoot === '..' || isAbsolute(fromRoot))
    throw new Error(`Refusing to write outside the output directory: ${path}`);
  return target;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Publishes a complete static site from one content snapshot and one design: every page from
 * the shared renderer, plus feeds, sitemaps, Markdown exports and the search index. No AI,
 * database or network; the output needs only a static file server.
 */
export async function buildSite(input: BuildSiteInput): Promise<BuildSiteResult> {
  const renderer = input.renderer ?? createRenderer();
  try {
    return await publish(input, renderer);
  } finally {
    if (!input.renderer) await renderer.close();
  }
}

async function publish(input: BuildSiteInput, renderer: Renderer): Promise<BuildSiteResult> {
  const { content, siteUrl } = input;
  const root = resolve(input.outputDir);
  const compiled = await renderer.compile(input.design);
  const design = compiled.design;
  if (!design) throw new DiagnosticError(compiled.diagnostics);
  const files = new Map<string, string>();
  const warnings: Diagnostic[] = [...design.warnings];
  const timings = { render: 0, files: 0, search: 0 };

  let started = performance.now();
  const { routes } = renderer.routes(content);
  const pages = await mapLimit(routes, input.concurrency ?? 8, async (route) => ({
    path: routeOutputPath(route),
    result: await renderer.renderPage({
      content,
      design: input.design,
      route,
      siteUrl,
      mode: 'production',
    }),
  }));
  for (const page of pages) {
    files.set(page.path, page.result.html);
    for (const warning of page.result.diagnostics)
      if (!warnings.some((item) => item.code === warning.code && item.path === warning.path))
        warnings.push(warning);
  }
  timings.render = performance.now() - started;

  started = performance.now();
  files.set(PLATFORM_CSS_PATH.slice(1), `${PLATFORM_CSS}\n`);
  files.set(SYNTAX_CSS_PATH.slice(1), `${content.syntaxCss}\n`);
  files.set(design.cssPath.slice(1), `${design.css}\n`);
  files.set('rss.xml', renderRss(content, siteUrl));
  for (const [path, xml] of renderSitemaps(routes, siteUrl)) files.set(path, xml);
  files.set('robots.txt', renderRobots(siteUrl));
  files.set('llms.txt', renderLlmsTxt(content, siteUrl));
  for (const post of content.posts)
    files.set(markdownExportPath(post), renderMarkdownExport(post, siteUrl));

  await mkdir(root, { recursive: true });
  const directories = new Set<string>();
  for (const path of files.keys()) directories.add(dirname(safeOutputPath(root, path)));
  for (const directory of directories) await mkdir(directory, { recursive: true });
  await mapLimit([...files], 32, ([path, body]) => writeFile(safeOutputPath(root, path), body));
  timings.files = performance.now() - started;

  if (input.search !== false) {
    started = performance.now();
    await writeSearchIndex(content, join(root, 'pagefind'));
    timings.search = performance.now() - started;
  }
  return {
    files: [...files.keys()].sort(),
    pages: pages.length,
    designCssPath: design.cssPath,
    warnings,
    timings,
  };
}

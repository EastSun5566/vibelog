import type { ContentSnapshot } from '../content/types.js';
import { workspaceHash, type DesignWorkspace } from '../design/workspace.js';
import { createRouteManifest, type RouteManifest } from '../routes/manifest.js';
import { DiagnosticError, onRoute, type Diagnostic } from '../shared/diagnostics.js';
import { sha256 } from '../shared/hash.js';
import type { CompileResult, DesignSummary } from './compile-design.js';
import { createTemplateContext } from './context.js';
import type { ReadabilityIssue } from '../security/readability.js';
import type { WriterTextEntry } from '../security/writer-text.js';
import { createJobRunner, type DesignJob, type DesignJobResult } from './design-jobs.js';
import {
  assemblePage,
  routeTemplatePath,
  type RenderPageInput,
  type RenderPageResult,
} from './render-page.js';
import {
  DEFAULT_POOL_OPTIONS,
  RenderProcessPool,
  type ProcessPoolOptions,
} from './process-pool.js';

/** Part of every page cache key: bump when the same inputs would render differently. */
export const RENDERER_VERSION = 'v3.3';

export interface RendererOptions extends Partial<ProcessPoolOptions> {
  /**
   * `process` (default) runs everything that touches design input in sandboxed child processes
   * with time and heap limits. `inline` runs it on the calling thread, with no hard limits and no
   * sandbox: for tests and trusted, bundled designs only.
   */
  isolation?: 'process' | 'inline';
  /** Bytes of rendered HTML kept for reuse. */
  pageCacheBytes?: number;
  /** Checked designs kept for reuse. */
  designCacheEntries?: number;
}

export interface RendererStats {
  pageHits: number;
  pageMisses: number;
  designHits: number;
  designMisses: number;
  cachedPageBytes: number;
}

export interface Renderer {
  /** Checks a design. Diagnostics carry the workspace file and, where known, line and column. */
  compile(design: DesignWorkspace): Promise<CompileResult<DesignSummary>>;
  /** Every route of a content snapshot; cached per snapshot. */
  routes(content: ContentSnapshot): RouteManifest;
  /**
   * The one renderer: previews and published sites both come from here, from the same content,
   * design and route. Throws a DiagnosticError when the design breaks a rule; warnings are in
   * the result.
   */
  renderPage(input: RenderPageInput): Promise<RenderPageResult>;
  /**
   * Checks one stylesheet with the design CSS policy and returns its canonical text, or null with
   * the diagnostics. For CSS that is not part of a saved design, such as a draft the model is
   * still writing; nothing is cached.
   */
  checkStylesheet(css: string): Promise<{ css: string | null; diagnostics: Diagnostic[] }>;
  /** Where the design puts words on the page the writer may not have written (ADR-035). */
  writerText(design: DesignWorkspace): Promise<WriterTextEntry[]>;
  /**
   * The design's readability issues for a blog in `language` (ADR-040); none for a design that
   * does not compile. Cached by workspace and language.
   */
  readability(design: DesignWorkspace, language: string): Promise<ReadabilityIssue[]>;
  stats(): RendererStats;
  close(): Promise<void>;
}

/** Map-based LRU: reading an entry makes it the newest. */
class Lru<V> {
  readonly #entries = new Map<string, V>();

  constructor(
    readonly limit: number,
    readonly sizeOf: (value: V) => number = () => 1,
  ) {}

  size = 0;

  get(key: string): V | undefined {
    const value = this.#entries.get(key);
    if (value !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.delete(key);
    const size = this.sizeOf(value);
    if (size > this.limit) return;
    this.#entries.set(key, value);
    this.size += size;
    while (this.size > this.limit) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }

  delete(key: string): void {
    const value = this.#entries.get(key);
    if (value === undefined) return;
    this.#entries.delete(key);
    this.size -= this.sizeOf(value);
  }
}

/** Failures that say nothing about the design, so they are never cached. */
function isTransient(result: DesignJobResult): boolean {
  return !result.ok && result.diagnostics.some((item) => item.code.startsWith('render.'));
}

/**
 * Creates a renderer with its own render process pool and caches: checked designs by workspace hash,
 * route manifests by content snapshot, and finished pages by renderer version, content, design,
 * route, mode, preview path and site URL. No state is shared between renderers.
 */
export function createRenderer(options: RendererOptions = {}): Renderer {
  const isolation = options.isolation ?? 'process';
  const pool = isolation === 'process' ? new RenderProcessPool(options) : null;
  const run: (job: DesignJob) => Promise<DesignJobResult> = pool
    ? (job) => pool.run(job)
    : createJobRunner();

  const designs = new Lru<Promise<CompileResult<DesignSummary>>>(options.designCacheEntries ?? 32);
  const routes = new Lru<RouteManifest>(8);
  const readable = new Lru<Promise<ReadabilityIssue[]>>(32);
  const pages = new Lru<RenderPageResult>(
    options.pageCacheBytes ?? 64 * 1024 * 1024,
    (page) => page.html.length * 2,
  );
  const stats = { pageHits: 0, pageMisses: 0, designHits: 0, designMisses: 0 };

  const compile = (design: DesignWorkspace): Promise<CompileResult<DesignSummary>> => {
    const hash = workspaceHash(design);
    const cached = designs.get(hash);
    if (cached) {
      stats.designHits += 1;
      return cached;
    }
    stats.designMisses += 1;
    const pending = run({ kind: 'compile', hash, files: design.files }).then(
      (result) => {
        if (isTransient(result)) designs.delete(hash);
        if (result.ok && 'summary' in result)
          return { design: result.summary, diagnostics: result.diagnostics };
        return { design: null, diagnostics: result.ok ? [] : result.diagnostics };
      },
      (cause: unknown) => {
        designs.delete(hash);
        throw cause;
      },
    );
    designs.set(hash, pending);
    return pending;
  };

  return {
    compile,
    routes(content) {
      const cached = routes.get(content.id);
      if (cached) return cached;
      const manifest = createRouteManifest(content);
      routes.set(content.id, manifest);
      return manifest;
    },
    async renderPage(input) {
      const { design, diagnostics } = await compile(input.design);
      if (!design) throw new DiagnosticError(onRoute(diagnostics, input.route.path));
      const key = sha256(
        JSON.stringify([
          RENDERER_VERSION,
          input.content.id,
          design.hash,
          input.route.path,
          input.mode,
          input.mode === 'preview' ? (input.basePath ?? '') : '',
          input.siteUrl,
        ]),
      );
      const cached = pages.get(key);
      if (cached) {
        stats.pageHits += 1;
        return cached;
      }
      stats.pageMisses += 1;
      const { globals, scope } = createTemplateContext(input.content, input.route);
      const result = await run({
        kind: 'render',
        hash: design.hash,
        files: input.design.files,
        route: routeTemplatePath(design, input.route),
        layout: design.manifest.layout,
        globals,
        scope,
      });
      if (!result.ok) throw new DiagnosticError(onRoute(result.diagnostics, input.route.path));
      if (!('html' in result))
        throw new Error('Render process answered a render job with a compile result');
      const page = assemblePage(input, design, result.html);
      pages.set(key, page);
      return page;
    },
    async checkStylesheet(css) {
      const result = await run({ kind: 'stylesheet', css });
      if (!result.ok) return { css: null, diagnostics: result.diagnostics };
      if (!('css' in result))
        throw new Error('Render process answered a stylesheet job with another result');
      return { css: result.css, diagnostics: [] };
    },
    async writerText(design) {
      const result = await run({ kind: 'writer-text', files: design.files });
      if (!result.ok || !('writerText' in result))
        throw new Error('Render process answered a writer-text job with another result');
      return result.writerText;
    },
    readability(design, language) {
      const hash = workspaceHash(design);
      const key = `${hash}\n${language}`;
      const cached = readable.get(key);
      if (cached) return cached;
      const pending = run({ kind: 'readability', hash, files: design.files, language }).then(
        (result) => {
          if (!result.ok || !('readability' in result))
            throw new Error('Render process answered a readability job with another result');
          return result.readability;
        },
      );
      pending.catch(() => {
        readable.delete(key);
      });
      readable.set(key, pending);
      return pending;
    },
    stats() {
      return { ...stats, cachedPageBytes: pages.size };
    },
    async close() {
      await pool?.close();
    },
  };
}

export { DEFAULT_POOL_OPTIONS };

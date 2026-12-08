// A local Studio: the Studio and the preview on two origins, with in-memory stores and the
// engine's fixture blog (or synthetic posts). For development, the browser smoke test and
// benchmarks; the application mounts the same two apps in Phase 7.
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import type { Hono } from 'hono';
import {
  closeSearch,
  createAgentModel,
  createContentSnapshot,
  createGenerationService,
  createMemoryGenerationStore,
  createMemoryDesignStore,
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewSearchCache,
  createPreviewService,
  createRenderer,
  loadBundledDesign,
  readSourceArtifact,
  type AgentBudgets,
  type AgentModel,
  type ContentSnapshot,
  type DesignStore,
  type DraftPointer,
  type GenerationService,
  type GenerationStore,
  type Inspector,
  type PreviewService,
  type Renderer,
} from '@vibelog/engine';
import {
  editorialRedesignSteps,
  scriptedAgentModel,
  syntheticContent,
} from '@vibelog/engine/testing';
import { createPlaywrightInspector } from '@vibelog/engine/inspection';
import { createPreviewApp, createStudioApp } from '../src/server/index.js';

export const BLOG_ID = 'dev-blog';
export const SITE_URL = 'https://writer.example.com';

export interface StudioHost {
  studioUrl: string;
  previewOrigin: string;
  content: ContentSnapshot;
  renderer: Renderer;
  designs: DesignStore;
  drafts: DraftPointer;
  preview: PreviewService;
  generations: GenerationService;
  generationStore: GenerationStore;
  inspector: Inspector | undefined;
  close(): Promise<void>;
}

export interface StudioHostOptions {
  posts?: number;
  studioPort?: number;
  previewPort?: number;
  /**
   * The design agent's model. By default a scripted model that always makes the same
   * editorial redesign (no API key, no network); `VIBELOG_AI_PROVIDER` and `VIBELOG_AI_MODEL`
   * select a real provider, whose key comes from the provider's usual environment variable.
   */
  model?: () => AgentModel;
  /** How fast the scripted model streams. */
  tokensPerSecond?: number;
  budgets?: Partial<AgentBudgets>;
  /**
   * Checks the agent's layout changes in a browser (Phase 6). By default a local Chromium
   * (`CHROMIUM_PATH`, or Playwright's own), launched on first use; `false` turns it off.
   */
  inspector?: Inspector | false;
}

function defaultModel(options: StudioHostOptions): () => AgentModel {
  const provider = process.env.VIBELOG_AI_PROVIDER;
  const modelId = process.env.VIBELOG_AI_MODEL;
  if (provider && modelId) return () => createAgentModel(provider, modelId);
  return () =>
    scriptedAgentModel(editorialRedesignSteps(), { tokensPerSecond: options.tokensPerSecond });
}

function listen(
  app: { fetch: (request: Request) => Response | Promise<Response> },
  hostname: string,
  port: number,
) {
  return new Promise<{ server: ServerType; port: number }>((done) => {
    const server = serve({ fetch: app.fetch, hostname, port }, (info: AddressInfo) => {
      done({ server, port: info.port });
    });
  });
}

/** Two origins: different hostnames as well as ports, so they share no cookies either. */
export async function startStudioHost(options: StudioHostOptions = {}): Promise<StudioHost> {
  const fixture = await readSourceArtifact(
    join(import.meta.dirname, '..', '..', 'engine', 'fixtures', 'source'),
  );
  const raw = options.posts ? syntheticContent(fixture, options.posts) : fixture;
  const content = await createContentSnapshot(raw, { createdAt: new Date().toISOString() });
  const search = await mkdtemp(join(tmpdir(), 'vibelog-studio-search-'));
  const renderer = createRenderer();
  const designs = createMemoryDesignStore();
  const drafts = createMemoryDraftPointer();

  // The origins are needed before the apps exist: listen first, then build the apps.
  let apps: { preview: Pick<Hono, 'fetch'>; studio: Pick<Hono, 'fetch'> } | null = null;
  const unavailable = () => new Response('Starting', { status: 503 });
  const preview = await listen(
    { fetch: (request) => apps?.preview.fetch(request) ?? unavailable() },
    'localhost',
    options.previewPort ?? 0,
  );
  const studio = await listen(
    { fetch: (request) => apps?.studio.fetch(request) ?? unavailable() },
    '127.0.0.1',
    options.studioPort ?? 0,
  );
  const previewOrigin = `http://localhost:${String(preview.port)}`;
  const studioOrigin = `http://127.0.0.1:${String(studio.port)}`;
  const service = createPreviewService({
    designs,
    drafts,
    sessions: createMemoryPreviewSessionStore(),
    content: {
      current: () => Promise.resolve(content),
      get: (_blogId, id) => Promise.resolve(id === content.id ? content : null),
    },
    renderer,
    siteUrl: () => SITE_URL,
    defaultDesign: () => loadBundledDesign(),
    studioOrigin,
    search: createPreviewSearchCache({ directory: search }),
  });
  const generationStore = createMemoryGenerationStore();
  const model = options.model ?? defaultModel(options);
  const inspector =
    options.inspector === false
      ? undefined
      : (options.inspector ??
        createPlaywrightInspector({ executablePath: process.env.CHROMIUM_PATH }));
  const generations = createGenerationService({
    preview: service,
    store: generationStore,
    model: () => model(),
    budgets: options.budgets,
    inspector,
  });
  apps = {
    preview: createPreviewApp({ service, studioOrigin }),
    studio: createStudioApp({
      service,
      studioOrigin,
      previewOrigin,
      authenticate: () => Promise.resolve({ userId: 'dev', blogIds: [BLOG_ID] }),
      clientDir: join(import.meta.dirname, '..', 'dist', 'client'),
      generations: { service: generations, store: generationStore },
    }),
  };
  return {
    studioUrl: `${studioOrigin}/`,
    previewOrigin,
    content,
    renderer,
    designs,
    drafts,
    preview: service,
    generations,
    generationStore,
    inspector,
    async close() {
      await Promise.all(
        [preview.server, studio.server].map((server) => new Promise((done) => server.close(done))),
      );
      await renderer.close();
      await inspector?.close();
      await closeSearch();
      await rm(search, { recursive: true, force: true });
    },
  };
}

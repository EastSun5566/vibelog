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
  createContentSnapshot,
  createMemoryDesignStore,
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewSearchCache,
  createPreviewService,
  createRenderer,
  loadBundledDesign,
  readSourceArtifact,
  type ContentSnapshot,
  type DesignStore,
  type DraftPointer,
  type Renderer,
} from '@vibelog/engine';
import { syntheticContent } from '@vibelog/engine/testing';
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
  close(): Promise<void>;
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
export async function startStudioHost(
  options: { posts?: number; studioPort?: number; previewPort?: number } = {},
): Promise<StudioHost> {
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
  apps = {
    preview: createPreviewApp({ service, studioOrigin }),
    studio: createStudioApp({
      service,
      studioOrigin,
      previewOrigin,
      authenticate: () => Promise.resolve({ userId: 'dev', blogIds: [BLOG_ID] }),
      clientDir: join(import.meta.dirname, '..', 'dist', 'client'),
    }),
  };
  return {
    studioUrl: `${studioOrigin}/`,
    previewOrigin,
    content,
    renderer,
    designs,
    drafts,
    async close() {
      await Promise.all(
        [preview.server, studio.server].map((server) => new Promise((done) => server.close(done))),
      );
      await renderer.close();
      await closeSearch();
      await rm(search, { recursive: true, force: true });
    },
  };
}

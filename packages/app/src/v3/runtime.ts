import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyBlogDna,
  applyDirection,
  blogDirections,
  blogDna,
  closeSearch,
  createAgentModel,
  createContentSnapshot,
  createGenerationService,
  createPreviewSearchCache,
  createPreviewService,
  createRenderer,
  loadBundledDesign,
  publishSite,
  readSourceArtifact,
  saveDesignRevision,
  ENGINE_VERSION,
  THEMES,
  type AgentModel,
  type DesignWorkspace,
  type GenerationService,
  type GenerationStore,
  type PreviewService,
  type ProcessedPostCache,
  type PublishResult,
  type Renderer,
} from '@vibelog/core';
import type { OperationRuntimeConfig } from '../config.js';
import type { AppDatabase, BlogRecord } from '../database.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import { createReleaseSnapshot } from '../publication-diff.js';
import { createContentRepository, type ContentRepository } from './content.js';
import { createArtifactReleaseStore, createPostgresReleaseRegistry } from './releases.js';
import {
  createPostgresDesignStore,
  createPostgresDraftPointer,
  createPostgresGenerationStore,
  createPostgresPreviewSessionStore,
} from './stores.js';

type Rendered = NonNullable<Awaited<ReturnType<ProcessedPostCache['get']>>>;

/**
 * An upper bound of the memory a rendered post holds: V8 stores a string in one or two bytes a
 * character, so two bytes a character never undercounts.
 */
export function renderedPostBytes(value: Rendered): number {
  let characters = value.html.length;
  for (const heading of value.headings) characters += heading.slug.length + heading.text.length;
  for (const [className, style] of Object.entries(value.syntaxStyles))
    characters += className.length + style.length;
  return characters * 2;
}

export interface PostCacheLimits {
  /** Most posts kept. */
  maxEntries?: number;
  /** Most bytes kept, by `renderedPostBytes`; a post larger than this is not kept at all. */
  maxBytes?: number;
}

/**
 * Markdown results of recent imports, so a sync only processes posts that changed. Bounded by
 * count and by size: both the web process (512 MiB) and the worker hold one, and a note may be
 * 2 MiB of Markdown that renders to more.
 */
export function createLruPostCache({
  maxEntries = 2_000,
  maxBytes = 64 * 1024 * 1024,
}: PostCacheLimits = {}): ProcessedPostCache & { bytes(): number; size(): number } {
  const entries = new Map<string, { value: Rendered; bytes: number }>();
  let total = 0;
  const remove = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    total -= entry.bytes;
  };
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return Promise.resolve(entry?.value);
    },
    set(key, value) {
      remove(key);
      const bytes = renderedPostBytes(value);
      if (bytes > maxBytes) return Promise.resolve();
      entries.set(key, { value, bytes });
      total += bytes;
      while (entries.size > maxEntries || total > maxBytes) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
      return Promise.resolve();
    },
    bytes: () => total,
    size: () => entries.size,
  };
}

/**
 * A new blog's first design: the look picked on its preview page (ADR-037), else the one its Blog
 * DNA suggests (ADR-036), else the default. A picked look keeps the column width the notes ask for.
 */
export function startingDesign(design: DesignWorkspace, blog: BlogRecord): DesignWorkspace {
  const dna = blog.contentProfile
    ? blogDna({ profile: blog.contentProfile, language: blog.language })
    : null;
  const theme = THEMES.find((item) => item.key === blog.startingLook);
  if (theme) {
    const offered = dna ? blogDirections(dna) : [];
    const direction = offered.find((item) => item.key === theme.key) ?? {
      key: theme.key,
      label: theme.label,
      contentWidth: dna?.contentWidth ?? null,
      traits: [],
      suggested: false,
    };
    return applyDirection(design, direction);
  }
  return dna ? applyBlogDna(design, dna) : design;
}

/** A blog's public origin: `https://<username>.<app host>`. */
export function publicOrigin(config: Pick<OperationRuntimeConfig, 'appOrigin'>, username: string) {
  const app = new URL(config.appOrigin);
  return `${app.protocol}//${username}.${app.hostname}${app.port ? `:${app.port}` : ''}`;
}

export interface V3RuntimeOptions {
  database: AppDatabase;
  artifacts: ArtifactStore;
  config: OperationRuntimeConfig;
  /** The origin the Studio runs on: the only one preview pages talk to. */
  studioOrigin: string;
  /**
   * In the web process: hand started generations to the worker through the operation queue.
   * In the worker: run them here (`generations.execute`).
   */
  scheduleGenerations: boolean;
  /** Hands queued operations to the worker; called after a generation is queued. */
  dispatch?: () => Promise<unknown>;
  /** The design agent's model; by default the configured provider and model. */
  model?: (blogId: string) => AgentModel;
  /**
   * `inline` only for tests: it renders designs in this process, outside the render sandbox.
   * Refused when `NODE_ENV` is `production`. The default renders in sandboxed processes.
   */
  rendererIsolation?: 'process' | 'inline';
}

export interface V3Runtime {
  content: ContentRepository;
  preview: PreviewService;
  generations: GenerationService;
  generationStore: GenerationStore;
  renderer: Renderer;
  /**
   * Makes sure the blog has V3 content, building it from its source artifact once if not, and a
   * draft design: the default one with its Blog DNA's look, until the writer saves another.
   */
  prepare(blog: BlogRecord): Promise<void>;
  /** Imports a source artifact's directory as the blog's next content snapshot. */
  importSource(blogId: string, directory: string): Promise<{ id: string; unchanged: boolean }>;
  publish(
    blog: BlogRecord,
    input: { contentSnapshotId: string; designRevisionId: string; expectedLiveId: string | null },
  ): Promise<PublishResult>;
  /** Removes expired Studio sessions and old finished generations. */
  prune(): Promise<{ sessions: number; generations: number }>;
  close(): Promise<void>;
}

/** The V3 engine over the app's database and artifacts, shared by the web and the worker. */
export function createV3Runtime(options: V3RuntimeOptions): V3Runtime {
  if (options.rendererIsolation === 'inline' && process.env.NODE_ENV === 'production')
    throw new Error('rendererIsolation: inline renders designs unsandboxed; not in production');
  const { database, artifacts, config } = options;
  const content = createContentRepository({ database, artifacts });
  const designs = createPostgresDesignStore(database);
  const drafts = createPostgresDraftPointer(database);
  const sessions = createPostgresPreviewSessionStore(database);
  const generationStore = createPostgresGenerationStore(database);
  const renderer = createRenderer({ isolation: options.rendererIsolation });
  const posts = createLruPostCache();
  const scratch = join(tmpdir(), `vibelog-v3-${randomUUID()}`);
  // Preview pages carry canonical links to the public site; `siteUrl` is synchronous, so the
  // origins of blogs this process has prepared are kept here.
  const origins = new Map<string, string>();
  const remember = (blog: BlogRecord) => {
    origins.set(blog.id, publicOrigin(config, blog.username));
  };

  const preview = createPreviewService({
    designs,
    drafts,
    sessions,
    content: content.provider,
    renderer,
    siteUrl: (blogId) => origins.get(blogId) ?? config.appOrigin,
    defaultDesign: () => loadBundledDesign(),
    studioOrigin: options.studioOrigin,
    search: createPreviewSearchCache({ directory: join(scratch, 'search') }),
  });
  const model = options.model ?? (() => createAgentModel(config.aiProvider, config.aiModel));
  const generations = createGenerationService({
    preview,
    store: generationStore,
    model,
    ...(options.scheduleGenerations
      ? {
          schedule: async (generation) => {
            await database.createGenerationOperation(
              generation.ownerId,
              generation.blogId,
              generation.id,
            );
            await options.dispatch?.().catch((error: unknown) => {
              console.error(
                `[generation:${generation.id}] dispatch failed; outbox will retry`,
                error,
              );
            });
          },
        }
      : {}),
  });

  const importDirectory = async (blogId: string, directory: string) => {
    const snapshot = await createContentSnapshot(await readSourceArtifact(directory), {
      cache: posts,
    });
    return content.save(blogId, snapshot);
  };

  return {
    content,
    preview,
    generations,
    generationStore,
    renderer,
    async prepare(blog) {
      remember(blog);
      if (!(await content.current(blog.id))) {
        if (!blog.sourceArtifactId) throw new Error('Sync the blog before designing it');
        await mkdir(scratch, { recursive: true });
        const work = await mkdtemp(join(scratch, 'bootstrap-'));
        try {
          await artifacts.materializeArtifact(blog.sourceArtifactId, work);
          const record = await importDirectory(blog.id, work);
          // A sync that finished meanwhile set newer content: keep it.
          await content.setCurrent(blog.id, record.id, { onlyIfMissing: true });
        } finally {
          await rm(work, { recursive: true, force: true });
        }
      }
      if (await drafts.get(blog.id)) return;
      // A new blog starts from the look picked on its preview page (ADR-037), else from the one
      // its Blog DNA suggests (ADR-036).
      const design = await loadBundledDesign();
      const revision = await saveDesignRevision(designs, {
        blogId: blog.id,
        parentId: null,
        engineVersion: ENGINE_VERSION,
        source: 'system',
        prompt: null,
        workspace: startingDesign(design, blog),
      });
      // Losing the race means another request set a draft first: keep that one.
      await drafts.set(blog.id, revision.id, null);
    },
    async importSource(blogId, directory) {
      const before = await content.current(blogId);
      const record = await importDirectory(blogId, directory);
      return { id: record.id, unchanged: before?.id === record.id };
    },
    async publish(blog, input) {
      remember(blog);
      const snapshot = await content.byId(blog.id, input.contentSnapshotId);
      const revision = await designs.getRevision(input.designRevisionId);
      if (!snapshot || !revision || revision.blogId !== blog.id)
        throw new Error('The content or design to publish no longer exists');
      const workspace = await designs.getWorkspace(revision.workspaceHash);
      if (!workspace) throw new Error('The design to publish no longer exists');
      const loaded = await content.load(snapshot);
      return publishSite({
        blogId: blog.id,
        content: loaded,
        contentSnapshotId: snapshot.id,
        design: workspace,
        designRevisionId: revision.id,
        siteUrl: publicOrigin(config, blog.username),
        store: createArtifactReleaseStore(database, artifacts),
        registry: createPostgresReleaseRegistry(database, {
          snapshot: () => createReleaseSnapshot(blog),
        }),
        expectedLiveId: input.expectedLiveId,
        renderer,
      });
    },
    async prune() {
      return {
        sessions: await sessions.deleteExpired(),
        generations: await generations.prune(),
      };
    },
    async close() {
      await renderer.close();
      await closeSearch();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

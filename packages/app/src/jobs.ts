import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AiProviderRequestError,
  AiProviderTimeoutError,
  HackMdSource,
  analyzeDesignImpact,
  buildBlog,
  contentBuildIdentity,
  createAiProviderChain,
  createDevBuilder,
  isHackMdSourceError,
  searchIndexIdentity,
  structuralBuildIdentity,
  validateBlogDesignSpecV2,
  writeSourceSnapshot,
} from '@vibelog/core';
import type {
  AiProvider,
  BlogDesignSpecV2,
  BuildContentSummary,
  ContentSource,
} from '@vibelog/core';
import { parseSyncOperationPayload } from './blog-sync.js';
import type { OperationRuntimeConfig } from './config.js';
import type { AppDatabase, BlogRecord, OperationRecord } from './database.js';
import { OperationLeaseLostError } from './database.js';
import type { ArtifactStore } from './ports/artifact-store.js';
import type {
  OperationDispatcher,
  OperationExecutor,
  OperationQueue,
  OperationResult,
} from './ports/operation-queue.js';
import { createReleaseSnapshot } from './publication-diff.js';
import { copyPresentationDraft, draftHasContent, writeContentIdentity } from './design-draft.js';
import { materializeSearchCache } from './search-cache.js';
import { findReusableBuild } from './build-cache.js';
import { readNoteCache, writeNoteCache } from './hackmd-note-cache.js';

function safeTechnicalError(error: unknown): string {
  const message = error instanceof Error ? (error.stack ?? error.message) : 'Operation failed';
  const secrets = Object.entries(process.env).flatMap(([name, value]) =>
    value && value.length >= 8 && /(?:token|secret|api.?key|password|invite)/i.test(name)
      ? [value]
      : [],
  );
  return secrets
    .reduce((output, secret) => output.replaceAll(secret, '[REDACTED]'), message)
    .replaceAll(/(?:sk-|Bearer\s+)[A-Za-z0-9._-]+/gi, '[REDACTED]')
    .slice(0, 500);
}
export function operationPublicError(type: OperationRecord['type'], error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (type === 'sync') {
    if (isHackMdSourceError(error)) {
      const messages: Partial<Record<typeof error.code, string>> = {
        profile_not_found:
          'HackMD has no public profile with that username. Check it and try again.',
        rate_limited: 'HackMD is limiting requests. Try again later.',
        temporarily_unavailable: 'HackMD isn’t responding. Try again later.',
        request_timeout: 'HackMD isn’t responding. Try again later.',
        no_public_articles: 'This HackMD account does not have any public published articles.',
        sync_too_large:
          'This profile exceeds the 32 MiB total Markdown limit. Reduce its published content before syncing again.',
        metadata_too_large:
          'HackMD profile or article-list metadata exceeds the import limit. Try a smaller public profile.',
        incomplete_overview:
          'HackMD returned an incomplete article list. Nothing changed. Sync again later.',
      };
      const publicMessage = messages[error.code];
      if (publicMessage) return publicMessage;
    }
    if (message.includes('No articles selected'))
      return 'Select at least one article before building the blog draft.';
    return 'Sync failed. Try again later.';
  }
  if (type === 'generate_design')
    return error instanceof AiProviderTimeoutError
      ? 'AI took too long. Your design is unchanged. Try again.'
      : error instanceof AiProviderRequestError
        ? 'AI is unavailable. Your design is unchanged. Try again soon.'
        : 'AI couldn’t make a valid design. Your design is unchanged. Change the description and try again.';
  if (type === 'apply_design' || type === 'activate_design')
    return 'The design build failed. Your draft is unchanged. Try again.';
  return 'Publishing failed. Your draft and live site are unchanged. Try again.';
}
export class TerminalOperationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TerminalOperationError';
  }
}
export class RetryableOperationError extends Error {
  constructor(
    message: string,
    options?: ErrorOptions,
    readonly retryAfterSeconds = 5,
  ) {
    super(message, options);
    this.name = 'RetryableOperationError';
  }
}
function publicOrigin(config: OperationRuntimeConfig, username: string): string {
  const app = new URL(config.appOrigin);
  return `${app.protocol}//${username}.${app.hostname}${app.port ? `:${app.port}` : ''}`;
}
/**
 * True when a sync produced exactly what the current draft was built from: same posts (by content
 * hash), selection, site details and author, with the active design. Anything unknown rebuilds.
 */
function syncChangesNothing(
  blog: BlogRecord,
  site: { title: string; description: string; language: string },
  summary: BuildContentSummary,
  activeDesignId: string,
): boolean {
  if (!blog.contentManifest || blog.draftDesignRevisionId !== activeDesignId) return false;
  if (
    blog.title !== site.title ||
    blog.description !== site.description ||
    blog.language !== site.language ||
    blog.author !== summary.author.name
  )
    return false;
  const key = (
    posts: readonly (Omit<BuildContentSummary['posts'][number], 'tags'> & {
      tags?: readonly { name: string; slug: string }[];
    })[],
  ) =>
    JSON.stringify(
      posts
        .map((post) => [
          post.slug,
          post.title,
          post.description ?? null,
          post.publishedAt,
          post.updatedAt ?? null,
          post.included,
          post.contentHash ?? null,
          (post.tags ?? []).map((tag) => [tag.name, tag.slug]),
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  // A post without a content hash can't be compared, so it always rebuilds.
  if (summary.posts.some((post) => !post.contentHash)) return false;
  return key(blog.contentManifest) === key(summary.posts);
}

/**
 * Passes the AI's partial themes on at most every 700 ms, keeping only the latest, and stops once
 * the AI is done so a late write can't follow the final design. A failed write only skips a frame.
 * Numbering continues from `startSeq`: the editor only moves forward, so a retried operation must
 * not count from 1 again.
 */
const PREVIEW_INTERVAL_MS = 700;
function throttledPreview(write: (theme: unknown, seq: number) => Promise<void>, startSeq = 0) {
  let seq = startSeq;
  let lastWrite = 0;
  let pending: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const flush = () => {
    timer = undefined;
    if (stopped || pending === undefined) return;
    const theme = pending;
    pending = undefined;
    seq += 1;
    lastWrite = Date.now();
    void write(theme, seq).catch(() => undefined);
  };
  return {
    report: (theme: unknown) => {
      if (stopped) return;
      pending = theme;
      const wait = PREVIEW_INTERVAL_MS - (Date.now() - lastWrite);
      if (wait <= 0) flush();
      else timer ??= setTimeout(flush, wait);
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** Logs how long one stage of an operation or preview build took. */
export async function measure<T>(
  operationId: string,
  stage: string,
  work: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    console.info(
      JSON.stringify({
        event: 'operation_stage',
        operationId,
        stage,
        durationMs: Math.round(performance.now() - started),
      }),
    );
  }
}
export function reportBuildStage(operationId: string): (stage: string, durationMs: number) => void {
  return (stage, durationMs) => {
    console.info(JSON.stringify({ event: 'operation_stage', operationId, stage, durationMs }));
  };
}

export class AppOperationExecutor implements OperationExecutor {
  constructor(
    private readonly database: AppDatabase,
    private readonly artifacts: ArtifactStore,
    private readonly config: OperationRuntimeConfig,
    private readonly dependencies: {
      contentSource?: (username: string) => ContentSource;
      aiProvider?: () => AiProvider;
    } = {},
  ) {}
  async execute(operationId: string): Promise<OperationResult> {
    const operation = await this.database.claimOperation(operationId);
    if (!operation) {
      const current = await this.database.getOperation(operationId);
      if (!current || current.status === 'succeeded' || current.status === 'failed')
        return { duplicate: true };
      const retryAfter = current.leaseExpiresAt
        ? Math.max(5, Math.ceil((Date.parse(current.leaseExpiresAt) - Date.now()) / 1000))
        : 5;
      throw new RetryableOperationError('Operation is still in progress', undefined, retryAfter);
    }
    try {
      const result = await this.executeClaimed(operation);
      console.info(
        JSON.stringify({
          event: 'operation_total',
          operationId: operation.id,
          type: operation.type,
          durationMs: Date.now() - Date.parse(operation.createdAt),
        }),
      );
      return result;
    } catch (error) {
      if (error instanceof OperationLeaseLostError)
        throw new RetryableOperationError(error.message, { cause: error });
      console.error(
        `[operation:${operation.id}] ${operation.type} failed: ${safeTechnicalError(error)}`,
      );
      const publicError = operationPublicError(operation.type, error);
      try {
        await this.database.failOperation(operation, publicError);
      } catch (persistenceError) {
        throw new RetryableOperationError('Could not persist operation failure', {
          cause: persistenceError,
        });
      }
      throw new TerminalOperationError(publicError, { cause: error });
    }
  }
  private async executeClaimed(operation: OperationRecord): Promise<OperationResult> {
    const blog = await this.database.getBlog(operation.blogId);
    if (!blog || blog.userId !== operation.userId) throw new Error('Blog not found');
    if (operation.type === 'sync') {
      const work = await mkdtemp(join(tmpdir(), 'vibelog-sync-'));
      const sourceArtifact = await this.database.createArtifact(blog.id, 'source');
      const draftArtifact = await this.database.createArtifact(blog.id, 'draft');
      try {
        await this.database.updateOperationProgress(
          operation,
          { kind: 'determinate', value: 0, max: 4 },
          'Reading HackMD',
        );
        const source: ContentSource =
          this.dependencies.contentSource?.(blog.hackmdUsername) ??
          new HackMdSource(blog.hackmdUsername, {
            baseUrl: this.config.hackmdBaseUrl,
            cache: await measure(operation.id, 'note-cache-read', () =>
              readNoteCache(this.artifacts, blog.sourceArtifactId, blog.hackmdUsername),
            ),
          });
        const [{ posts }, author] = await measure(operation.id, 'content-fetch', () =>
          Promise.all([source.getPosts(), source.getAuthor()]),
        );
        const payload = parseSyncOperationPayload(operation.payload);
        const site =
          payload.intent === 'identity'
            ? payload.site
            : {
                title: blog.title ?? `${author.name}'s blog`,
                description: blog.description ?? author.bio,
                language: blog.language,
              };
        await writeFile(join(work, 'vibelog.config.json'), JSON.stringify({ site }), {
          mode: 0o600,
        });
        const snapshotSource: ContentSource = {
          name: source.name,
          getPosts: () => Promise.resolve({ posts }),
          getAuthor: () => Promise.resolve(author),
        };
        const builder = createDevBuilder({ root: work, contentSource: snapshotSource });
        await measure(operation.id, 'prepare-source', () =>
          builder.prepare({ installDependencies: false }),
        );
        const excludedSlugs =
          payload.excludedSlugs ??
          blog.contentManifest?.filter((post) => !post.included).map((post) => post.slug) ??
          [];
        const summary = await measure(operation.id, 'source-snapshot', () =>
          builder.fetchContent({ excludedSlugs }),
        );
        const activeDesign = await this.database.getActiveDesign(blog.id);
        if (!activeDesign) throw new Error('Active design not found');
        const current = {
          sourceArtifactId: blog.sourceArtifactId,
          draftArtifactId: blog.draftArtifactId,
        };
        if (
          payload.intent === 'content' &&
          current.sourceArtifactId &&
          current.draftArtifactId &&
          syncChangesNothing(blog, site, summary, activeDesign.id)
        ) {
          // Nothing new in HackMD: keep the current draft instead of rebuilding the same site.
          // The note cache still refreshes, so cached bodies don't age out on unchanged syncs.
          if (source instanceof HackMdSource) {
            const cacheDirectory = join(work, 'note-cache');
            await mkdir(cacheDirectory);
            await writeNoteCache(cacheDirectory, blog.hackmdUsername, source.noteCache());
            await this.artifacts.uploadDirectory(current.sourceArtifactId, cacheDirectory);
          }
          await Promise.all([
            this.database.markArtifactCleanup(sourceArtifact.id),
            this.database.markArtifactCleanup(draftArtifact.id),
          ]);
          const message = 'Already up to date';
          await measure(operation.id, 'commit-unchanged', () =>
            this.database.completeUnchangedSyncOperation(
              operation,
              {
                sourceArtifactId: current.sourceArtifactId ?? '',
                draftArtifactId: current.draftArtifactId ?? '',
              },
              { message },
            ),
          );
          return { message };
        }
        await this.database.updateOperationProgress(
          operation,
          { kind: 'determinate', value: 2, max: 4 },
          'Building static preview',
        );
        const sourceDirectory = join(work, 'source');
        await writeSourceSnapshot(builder.vibelogDir, sourceDirectory, summary);
        if (source instanceof HackMdSource)
          await writeNoteCache(sourceDirectory, blog.hackmdUsername, source.noteCache());
        await measure(operation.id, 'upload-source', () =>
          this.artifacts.uploadDirectory(sourceArtifact.id, sourceDirectory),
        );
        const compileRoot = join(work, 'compile');
        const output = join(compileRoot, 'dist');
        const publicSite = publicOrigin(this.config, blog.username);
        await buildBlog({
          sourceDir: sourceDirectory,
          design: activeDesign.config,
          workDir: compileRoot,
          outDir: output,
          site: publicSite,
          searchIdentity: searchIndexIdentity(sourceArtifact.id, publicSite),
          buildIdentity: structuralBuildIdentity(
            sourceArtifact.id,
            activeDesign.config,
            publicSite,
          ),
          onStageTiming: reportBuildStage(operation.id),
        });
        await writeContentIdentity(
          output,
          contentBuildIdentity(sourceArtifact.id, activeDesign.config, publicSite),
        );
        await measure(operation.id, 'upload-draft', () =>
          this.artifacts.uploadDirectory(draftArtifact.id, output),
        );
        const message =
          payload.intent === 'identity'
            ? 'Blog details and content updated'
            : payload.intent === 'selection'
              ? 'Article selection and draft updated'
              : 'Content synced';
        await measure(operation.id, 'commit-draft', () =>
          this.database.completeSyncOperation(
            operation,
            {
              ...site,
              author: summary.author.name,
              sourceArtifactId: sourceArtifact.id,
              draftArtifactId: draftArtifact.id,
              designRevisionId: activeDesign.id,
              contentProfile: summary.contentProfile,
              contentManifest: summary.posts,
            },
            { message },
          ),
        );
        return { message };
      } catch (error) {
        await Promise.all([
          this.database.markArtifactCleanup(sourceArtifact.id),
          this.database.markArtifactCleanup(draftArtifact.id),
        ]);
        throw error;
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
    if (
      operation.type === 'generate_design' ||
      operation.type === 'apply_design' ||
      operation.type === 'activate_design'
    ) {
      if (!blog.sourceArtifactId || !blog.contentProfile)
        throw new Error('Sync the content before changing the design');
      const currentSourceArtifactId = blog.sourceArtifactId;
      const contentProfile = blog.contentProfile;
      const sourceArtifactId = operation.payload.sourceArtifactId;
      if (sourceArtifactId !== blog.sourceArtifactId)
        throw new Error('Source changed before design build');
      let design: BlogDesignSpecV2;
      if (operation.type === 'generate_design') {
        await this.database.updateOperationProgress(
          operation,
          { kind: 'indeterminate' },
          'AI is shaping your design…',
        );
        const prompt = operation.payload.prompt;
        if (typeof prompt !== 'string') throw new Error('Design description is required');
        const current = await this.database.getActiveDesign(blog.id);
        if (!current) throw new Error('Active design not found');
        if (
          current.id !== operation.payload.baseRevisionId ||
          current.id !== operation.payload.draftDesignRevisionId ||
          blog.draftDesignRevisionId !== current.id
        )
          throw new Error('Active design changed before generation');
        const baseDesign = validateBlogDesignSpecV2(operation.payload.baseDesign);
        // A retry after a worker crash continues the previous attempt's numbering.
        const previousSeq = operation.result?.previewSeq;
        const startSeq = typeof previousSeq === 'number' ? previousSeq : 0;
        const preview = throttledPreview(
          (theme, seq) =>
            this.database.updateOperationPreview(
              operation,
              theme,
              seq,
              seq === startSeq + 1 ? 'Applying colors and fonts…' : undefined,
            ),
          startSeq,
        );
        design = await measure(operation.id, 'ai', () =>
          (
            this.dependencies.aiProvider?.() ??
            createAiProviderChain(
              this.config.aiProvider,
              this.config.aiModel,
              this.config.aiFallbackModels,
            )
          ).generate(
            {
              blog: {
                title: blog.title ?? blog.username,
                description: blog.description ?? '',
                author: blog.author ?? blog.username,
              },
              contentProfile,
              currentDesign: baseDesign,
              prompt,
            },
            { sessionId: operation.id, onPartialTheme: preview.report },
          ),
        ).finally(preview.stop);
      } else if (operation.type === 'apply_design') {
        design = validateBlogDesignSpecV2(operation.payload.design);
      } else {
        const revisionId = operation.payload.designRevisionId;
        if (typeof revisionId !== 'string') throw new Error('Design revision is required');
        const revision = await this.database.getDesignRevision(revisionId, blog.id);
        if (!revision) throw new Error('Design revision not found');
        design = revision.config;
      }
      design = validateBlogDesignSpecV2(design);
      const active = await this.database.getActiveDesign(blog.id);
      if (!active) throw new Error('Active design not found');
      const site = publicOrigin(this.config, blog.username);
      const buildIdentity = structuralBuildIdentity(currentSourceArtifactId, design, site);
      const impact = analyzeDesignImpact(active.config, design);
      console.info(JSON.stringify({ event: 'design_impact', operationId: operation.id, impact }));
      if (impact === 'none') {
        const revision = await this.database.completeNoopDesignOperation(operation, {
          message: 'Design unchanged',
        });
        return { message: 'Design unchanged', revisionId: revision.id };
      }
      if (
        impact === 'presentation' &&
        blog.draftArtifactId &&
        blog.draftDesignRevisionId === active.id
      ) {
        const draftArtifactId = blog.draftArtifactId;
        let reuseDraft = false;
        try {
          reuseDraft = await measure(operation.id, 'draft-content-check', () =>
            draftHasContent(
              this.artifacts,
              draftArtifactId,
              contentBuildIdentity(currentSourceArtifactId, design, site),
              structuralBuildIdentity(currentSourceArtifactId, active.config, site),
            ),
          );
        } catch {
          /* An unreadable marker is a cache miss; rebuild from source. */
        }
        if (reuseDraft) {
          // Same HTML: the preview compiles design.css per request, and publishing restyles the
          // release, so only the design revision changes here.
          const revision = await measure(operation.id, 'commit-design', () =>
            this.database.completeDesignOperation(
              operation,
              design,
              draftArtifactId,
              { message: 'New design ready' },
              { reuseDraft: true },
            ),
          );
          return { message: 'New design ready', revisionId: revision.id };
        }
      }
      let reusable: string | undefined;
      try {
        const candidates = await this.database.listBuildCacheCandidates(blog.id);
        reusable = await measure(operation.id, 'build-cache-read', () =>
          findReusableBuild(this.artifacts, candidates, buildIdentity),
        );
      } catch {
        reusable = undefined;
      }
      if (reusable) {
        const artifact = await this.database.createArtifact(blog.id, 'draft');
        try {
          await measure(operation.id, 'build-cache-copy', () =>
            this.artifacts.copyArtifact(reusable, artifact.id),
          );
          const revision = await measure(operation.id, 'commit-draft', () =>
            this.database.completeDesignOperation(operation, design, artifact.id, {
              message: 'New design ready',
            }),
          );
          return { message: 'New design ready', revisionId: revision.id };
        } catch (error) {
          await this.database.markArtifactCleanup(artifact.id);
          throw error;
        }
      }
      const work = await mkdtemp(join(tmpdir(), 'vibelog-design-'));
      const artifact = await this.database.createArtifact(blog.id, 'draft');
      try {
        await this.database.updateOperationProgress(
          operation,
          { kind: 'determinate', value: 1, max: 3 },
          'Building design preview',
        );
        const sourceDirectory = join(work, 'source');
        await measure(operation.id, 'materialize-source', () =>
          this.artifacts.materializeArtifact(currentSourceArtifactId, sourceDirectory),
        );
        const compileRoot = join(work, 'compile');
        const output = join(compileRoot, 'dist');
        const identity = searchIndexIdentity(currentSourceArtifactId, site);
        let searchCache: Awaited<ReturnType<typeof materializeSearchCache>>;
        const previousDraft = blog.draftArtifactId;
        if (previousDraft) {
          try {
            searchCache = await measure(operation.id, 'search-cache-read', () =>
              materializeSearchCache(
                this.artifacts,
                previousDraft,
                identity,
                join(work, 'search-cache'),
              ),
            );
          } catch {
            searchCache = undefined;
          }
        }
        await buildBlog({
          sourceDir: sourceDirectory,
          design,
          workDir: compileRoot,
          outDir: output,
          site,
          searchIdentity: identity,
          searchCache,
          buildIdentity,
          onStageTiming: reportBuildStage(operation.id),
        });
        await writeContentIdentity(
          output,
          contentBuildIdentity(currentSourceArtifactId, design, site),
        );
        await measure(operation.id, 'upload-draft', () =>
          this.artifacts.uploadDirectory(artifact.id, output),
        );
        const revision = await measure(operation.id, 'commit-draft', () =>
          this.database.completeDesignOperation(operation, design, artifact.id, {
            message: 'New design ready',
          }),
        );
        return { message: 'New design ready', revisionId: revision.id };
      } catch (error) {
        await this.database.markArtifactCleanup(artifact.id);
        throw error;
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
    if (!blog.draftArtifactId) throw new Error('Sync content before publishing');
    const contentVersion = operation.payload.contentVersion;
    const designRevisionId = operation.payload.designRevisionId;
    const draftArtifactId = operation.payload.draftArtifactId;
    if (
      !Number.isInteger(contentVersion) ||
      typeof designRevisionId !== 'string' ||
      typeof draftArtifactId !== 'string' ||
      blog.contentVersion !== contentVersion ||
      blog.draftArtifactId !== draftArtifactId ||
      blog.draftDesignRevisionId !== designRevisionId
    )
      throw new Error('Publish snapshot is invalid');
    const releaseDesign = await this.database.getDesignRevision(designRevisionId, blog.id);
    if (!releaseDesign) throw new Error('Design revision not found');
    const site = publicOrigin(this.config, blog.username);
    const artifact = await this.database.createArtifact(blog.id, 'release');
    try {
      await this.database.updateOperationProgress(
        operation,
        { kind: 'determinate', value: 0, max: 3 },
        'Copying draft',
      );
      // Presentation-only edits leave the draft's design.css stale, so restyle the release.
      await measure(operation.id, 'copy-release', () =>
        copyPresentationDraft(this.artifacts, draftArtifactId, artifact.id, releaseDesign.config),
      );
      const result = { message: 'Site published', url: site };
      await this.database.completePublishOperation(
        operation,
        artifact.id,
        createReleaseSnapshot(blog),
        result,
      );
      return result;
    } catch (error) {
      await this.database.markArtifactCleanup(artifact.id);
      throw error;
    }
  }
  async cleanupArtifact(id: string): Promise<void> {
    await this.artifacts.deleteArtifact(id);
    await this.database.deleteArtifactRecord(id);
  }
  async cleanupPending(): Promise<number> {
    const releases = await this.database.prunePublishedReleases();
    const pending = await this.database.listCleanupArtifacts();
    for (const item of pending) await this.cleanupArtifact(item.id);
    const transient = await this.database.pruneTransientData();
    console.info(
      JSON.stringify({
        event: 'maintenance_cleanup',
        releases: releases.length,
        artifacts: pending.length,
        ...transient,
      }),
    );
    return pending.length;
  }
}
export class OutboxDispatcher implements OperationDispatcher {
  constructor(
    private readonly database: AppDatabase,
    private readonly queue: OperationQueue,
  ) {}
  async dispatch(limit = 100): Promise<number> {
    await this.database.recoverExpiredOperations(limit);
    const events = await this.database.listPendingOutbox(limit);
    let sent = 0;
    for (const event of events) {
      try {
        await this.queue.enqueue(event.message);
        await this.database.markOutboxDispatched(event.id, event.message.traceId);
        sent += 1;
      } catch (error) {
        await this.database.noteOutboxAttempt(event.id);
        throw error;
      }
    }
    return sent;
  }
}

export class DeferredOutboxDispatcher implements OperationDispatcher {
  dispatch(): Promise<number> {
    return Promise.resolve(0);
  }
}

type DurableOutboxDatabase = Pick<
  AppDatabase,
  'getOperation' | 'listPendingOutbox' | 'markOutboxDispatched' | 'noteOutboxAttempt'
>;

/** Executes the transactional outbox directly for a single-host deployment. */
export class DurableOutboxWorker implements OperationDispatcher {
  constructor(
    private readonly database: DurableOutboxDatabase,
    private readonly executor: OperationExecutor,
  ) {}
  async dispatch(limit = 1): Promise<number> {
    const events = await this.database.listPendingOutbox(limit);
    let completed = 0;
    for (const event of events) {
      try {
        await this.executor.execute(event.operationId);
      } catch (error) {
        if (!(error instanceof TerminalOperationError)) {
          await this.database.noteOutboxAttempt(event.id);
          throw error;
        }
      }
      const operation = await this.database.getOperation(event.operationId);
      if (operation?.status === 'succeeded' || operation?.status === 'failed') {
        await this.database.markOutboxDispatched(event.id, event.message.traceId);
        completed += 1;
      }
    }
    return completed;
  }
}

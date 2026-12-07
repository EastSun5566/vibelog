import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HackMdSource,
  createDevBuilder,
  isHackMdSourceError,
  writeSourceSnapshot,
} from '@vibelog/core';
import type { ContentSource } from '@vibelog/core';
import { PublishError } from '@vibelog/engine';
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
import { readNoteCache, writeNoteCache } from './hackmd-note-cache.js';
import { publicOrigin, type V3Runtime } from './v3/runtime.js';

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
  if (error instanceof RetiredOperationError) return error.message;
  if (type === 'design_generation')
    return 'The design agent stopped unexpectedly. Your saved design is unchanged.';
  if (type === 'publish' && error instanceof PublishError) {
    if (error.failure === 'invalid')
      return `The release did not pass its checks, so nothing changed on your live site: ${
        error.diagnostics.find((item) => item.severity === 'error')?.message ??
        'the site does not build'
      }`;
    if (error.failure === 'conflict')
      return 'Another release went live while this one was being built. Check the live site, then publish again.';
  }
  return 'Publishing failed. Your draft and live site are unchanged. Try again.';
}
/** An operation queued by the V2 editor, whose pipeline this version no longer has. */
export class RetiredOperationError extends Error {
  constructor() {
    super(
      'This request was made by an earlier version of the editor. Open the Studio and try again.',
    );
    this.name = 'RetiredOperationError';
  }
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
    private readonly v3: V3Runtime,
    private readonly dependencies: {
      contentSource?: (username: string) => ContentSource;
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
    if (operation.type === 'sync') return this.sync(operation, blog);
    if (operation.type === 'publish') return this.publish(operation, blog);
    if (operation.type === 'design_generation') return this.generate(operation, blog);
    // Queued by the V2 editor before this version: the V2 design pipeline is gone.
    throw new RetiredOperationError();
  }
  /**
   * Reads the writer's public HackMD posts into a new source artifact (kept for the note cache
   * and as the raw import), and imports it as the blog's next content snapshot.
   */
  private async sync(operation: OperationRecord, blog: BlogRecord): Promise<OperationResult> {
    const work = await mkdtemp(join(tmpdir(), 'vibelog-sync-'));
    const sourceArtifact = await this.database.createArtifact(blog.id, 'source');
    try {
      await this.database.updateOperationProgress(
        operation,
        { kind: 'determinate', value: 0, max: 3 },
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
      await this.database.updateOperationProgress(
        operation,
        { kind: 'determinate', value: 1, max: 3 },
        'Preparing your posts',
      );
      const sourceDirectory = join(work, 'source');
      await writeSourceSnapshot(builder.vibelogDir, sourceDirectory, summary);
      if (source instanceof HackMdSource)
        await writeNoteCache(sourceDirectory, blog.hackmdUsername, source.noteCache());
      await measure(operation.id, 'upload-source', () =>
        this.artifacts.uploadDirectory(sourceArtifact.id, sourceDirectory),
      );
      const imported = await measure(operation.id, 'content-snapshot', () =>
        this.v3.importSource(blog.id, sourceDirectory),
      );
      await this.database.updateOperationProgress(
        operation,
        { kind: 'determinate', value: 2, max: 3 },
        'Saving',
      );
      const message =
        payload.intent === 'identity'
          ? 'Blog details and content updated'
          : payload.intent === 'selection'
            ? 'Article selection updated'
            : imported.unchanged
              ? 'Already up to date'
              : 'Content synced';
      await measure(operation.id, 'commit-sync', () =>
        this.database.completeV3SyncOperation(
          operation,
          {
            ...site,
            author: summary.author.name,
            sourceArtifactId: sourceArtifact.id,
            contentSnapshotId: imported.id,
            contentProfile: summary.contentProfile,
            contentManifest: summary.posts,
          },
          { message },
        ),
      );
      return { message };
    } catch (error) {
      await this.database.markArtifactCleanup(sourceArtifact.id);
      throw error;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  /** Builds, validates and uploads a release of the queued content and design, then makes it live. */
  private async publish(operation: OperationRecord, blog: BlogRecord): Promise<OperationResult> {
    const payload = operation.payload;
    if (payload.engine !== 'v3') throw new RetiredOperationError();
    const { contentSnapshotId, designRevisionId } = payload;
    const expectedLiveId = payload.expectedLiveId ?? null;
    if (
      typeof contentSnapshotId !== 'string' ||
      typeof designRevisionId !== 'string' ||
      (expectedLiveId !== null && typeof expectedLiveId !== 'string')
    )
      throw new Error('Publish payload is invalid');
    const url = publicOrigin(this.config, blog.username);
    // A retry after the release went live (the worker died before recording success) is done.
    const live = await this.database.getActiveRelease(blog.id);
    if (
      live &&
      live.id !== expectedLiveId &&
      live.contentSnapshotId === contentSnapshotId &&
      live.designRevisionV3Id === designRevisionId
    ) {
      const result = { message: 'Site published', url, releaseId: live.id };
      await this.database.completeOperation(operation, result);
      return result;
    }
    await this.database.updateOperationProgress(
      operation,
      { kind: 'indeterminate' },
      'Building and checking the release',
    );
    const published = await measure(operation.id, 'publish', () =>
      this.v3.publish(blog, { contentSnapshotId, designRevisionId, expectedLiveId }),
    );
    console.info(
      JSON.stringify({
        event: 'publish_timings',
        operationId: operation.id,
        files: published.release.files,
        bytes: published.release.totalBytes,
        ...Object.fromEntries(
          Object.entries(published.timings).map(([stage, ms]) => [stage, Math.round(ms)]),
        ),
      }),
    );
    const result = { message: 'Site published', url, releaseId: published.release.id };
    await this.database.completeOperation(operation, result);
    return result;
  }
  /** Runs a design agent run started in the web process; its own status says how it ended. */
  private async generate(operation: OperationRecord, blog: BlogRecord): Promise<OperationResult> {
    const generationId = operation.payload.generationId;
    if (typeof generationId !== 'string') throw new Error('Generation payload is invalid');
    await this.v3.prepare(blog);
    const generation = await this.v3.generations.execute(generationId);
    const result = { message: 'Design agent finished', generationStatus: generation.status };
    await this.database.completeOperation(operation, result);
    return result;
  }
  async cleanupArtifact(id: string): Promise<void> {
    await this.artifacts.deleteArtifact(id);
    await this.database.deleteArtifactRecord(id);
  }
  async cleanupPending(): Promise<number> {
    const releases = await this.database.prunePublishedReleases();
    const v3Storage = await this.database.pruneV3Storage();
    const v3Transient = await this.v3.prune();
    const pending = await this.database.listCleanupArtifacts();
    for (const item of pending) await this.cleanupArtifact(item.id);
    const transient = await this.database.pruneTransientData();
    console.info(
      JSON.stringify({
        event: 'maintenance_cleanup',
        releases: releases.length,
        artifacts: pending.length,
        contentSnapshots: v3Storage.snapshots,
        abandonedUploads: v3Storage.uploads,
        studioSessions: v3Transient.sessions,
        generations: v3Transient.generations,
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

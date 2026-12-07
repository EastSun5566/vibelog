import { createHmac, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { AppVariables } from '../src/auth.js';
import { edgeIdentity } from '../src/security/edge-identity.js';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, sql } from 'drizzle-orm';
import { DEFAULT_DESIGN_V2 } from '@vibelog/core';
import {
  AppDatabase,
  BlogAddressTakenError,
  MAX_OPERATION_ATTEMPTS,
  OperationLeaseLostError,
} from '../src/database.js';
import { AppOperationExecutor, OutboxDispatcher, RetryableOperationError } from '../src/jobs.js';
import type { V3Runtime } from '../src/v3/runtime.js';
import { loadWorkerConfig } from '../src/config.js';
import { smokeWorker } from '../scripts/worker-smoke.js';
import { CloudTasksRequestVerifier } from '../src/adapters/cloud-tasks-request-verifier.js';
import { AgentRepository, operationResult } from '../src/agent/repository.js';
import { stateVersion } from '../src/agent/contracts.js';
import { agentRoutes as createAgentRoutes } from '../src/agent/routes.js';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { createV3Runtime } from '../src/v3/runtime.js';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonError, requestContext } from '../src/http.js';
import { agentDailyUsage, agentGrants, agentPairings, agentRequests } from '../src/schema.js';
import { handleOperationTask } from '../src/adapters/cloud-tasks-transport.js';
import {
  aiDailyUsage,
  blogV3State,
  blogs,
  operationOutbox,
  operations,
  previewSessions,
  publishedReleases,
  rateLimit,
  user,
} from '../src/schema.js';

const url = process.env.TEST_DATABASE_URL;
/**
 * Other integration test files share this database in parallel, so outbox checks are scoped to the
 * operations a test owns rather than the whole table.
 */
async function pendingOutbox(database: AppDatabase, operationId: string) {
  return (await database.listPendingOutbox(1000)).filter(
    (event) => event.operationId === operationId,
  );
}
/** A real V3 engine for agent routes: one per database and origin, files in a temporary directory. */
const v3Directory = join(tmpdir(), `vibelog-agent-v3-${randomUUID()}`);
const v3Artifacts = new FilesystemArtifactStore(v3Directory);
const v3Runtimes = new Map<string, { v3: V3Runtime; executor: AppOperationExecutor }>();
const v3Databases = new Map<AppDatabase, string>();
function v3Of(db: AppDatabase, origin: string) {
  if (!v3Databases.has(db)) v3Databases.set(db, randomUUID());
  const key = `${v3Databases.get(db) ?? ''}\n${origin}`;
  let entry = v3Runtimes.get(key);
  if (!entry) {
    const config = loadWorkerConfig({
      DATABASE_URL: url ?? 'postgresql://unused',
      OBJECT_STORE: 'filesystem',
      OBJECT_STORE_DIRECTORY: v3Directory,
      APP_ORIGIN: origin,
    });
    const v3 = createV3Runtime({
      database: db,
      artifacts: v3Artifacts,
      config,
      studioOrigin: origin,
      scheduleGenerations: false,
      rendererIsolation: 'inline',
    });
    entry = { v3, executor: new AppOperationExecutor(db, v3Artifacts, config, v3) };
    v3Runtimes.set(key, entry);
  }
  return entry;
}
function agentRoutes(
  db: AppDatabase,
  dispatcher: Parameters<typeof createAgentRoutes>[1],
  origin: string,
  config: { edgeSharedSecret?: string; betterAuthSecret: string },
) {
  return createAgentRoutes(
    db,
    dispatcher,
    origin,
    { ...config, appOrigin: origin },
    v3Of(db, origin).v3,
  );
}
/** Writes a source artifact as a sync stores it, so V3 can build content from it. */
async function seedSource(
  artifactId: string,
  posts: { slug: string; title: string; date?: string }[],
  title = 'Writer',
) {
  await v3Artifacts.putObject(
    artifactId,
    'source.json',
    JSON.stringify({
      version: 1,
      site: { title, description: '', language: 'en' },
      author: { name: 'Writer', bio: '' },
      contentProfile: {
        postCount: posts.length,
        tagCount: 0,
        averageLength: 'short',
        codeUsage: 'none',
        imageUsage: 'none',
        mathUsage: 'none',
      },
    }),
  );
  await v3Artifacts.putObject(artifactId, 'content/author.md', '---\nname: Writer\n---\n');
  for (const post of posts)
    await v3Artifacts.putObject(
      artifactId,
      `content/blog/${post.slug}.md`,
      `---\ntitle: ${JSON.stringify(post.title)}\ndescription: ""\ndate: ${post.date ?? '2026-01-01'}\nslug: ${post.slug}\ntags: []\n---\n\n${post.title} body.\n`,
    );
}
afterAll(async () => {
  await Promise.all([...v3Runtimes.values()].map(({ v3 }) => v3.close()));
  await rm(v3Directory, { recursive: true, force: true });
});

describe.skipIf(!url)('PostgreSQL operation repository', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const userId = randomUUID();
  const rateKey = `magic:${randomUUID()}`;
  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    await database.db
      .insert(user)
      .values({ id: userId, name: 'Writer', email: `${userId}@example.com` });
  });
  afterAll(async () => {
    await database.db.delete(user).where(eq(user.id, userId));
    await database.db.delete(rateLimit).where(eq(rateLimit.key, rateKey));
    await database.close();
  });
  it('commits operation and outbox together, then claims only once', async () => {
    const { operation } = await database.createBlog(
      userId,
      `writer-${userId.slice(0, 6)}`,
      'writer',
    );
    expect(await pendingOutbox(database, operation.id)).toHaveLength(1);
    const [first, second] = await Promise.all([
      database.claimOperation(operation.id),
      database.claimOperation(operation.id),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await database.claimOperation(operation.id)).toBeNull();
    await database.db
      .update(operations)
      .set({
        attempts: MAX_OPERATION_ATTEMPTS,
        leaseExpiresAt: new Date('2026-08-28T00:00:00.000Z'),
      })
      .where(eq(operations.id, operation.id));
    expect(await database.claimOperation(operation.id)).toBeNull();
    expect((await database.getOperation(operation.id))?.status).toBe('failed');
  });
  it('marks outbox delivery without coupling the message to Cloud Tasks', async () => {
    const sent: unknown[] = [];
    const dispatcher = new OutboxDispatcher(database, {
      enqueue: (message) => {
        sent.push(message);
        return Promise.resolve();
      },
    });
    expect(await dispatcher.dispatch()).toBeGreaterThan(0);
    expect(sent[0]).toMatchObject({ version: 1 });
    const dispatched = new Set(
      sent.map((message) => (message as { operationId: string }).operationId),
    );
    expect(
      (await database.listPendingOutbox(1000)).filter((event) => dispatched.has(event.operationId)),
    ).toEqual([]);
  });
  it('serializes concurrent email rate-limit consumption and resets after the window', async () => {
    const at = new Date('2026-08-29T00:00:00.000Z');
    expect(
      (
        await Promise.all([
          database.consumeRateLimit(rateKey, 1, 60, at),
          database.consumeRateLimit(rateKey, 1, 60, at),
        ])
      ).sort(),
    ).toEqual([false, true]);
    expect(
      await database.consumeRateLimit(rateKey, 1, 60, new Date('2026-08-29T00:01:00.000Z')),
    ).toBe(true);
  });
  it('allows only one user to claim a blog address', async () => {
    const ids = [randomUUID(), randomUUID()];
    const username = `shared-${randomUUID().slice(0, 8)}`;
    try {
      await database.db
        .insert(user)
        .values(ids.map((id) => ({ id, name: 'Writer', email: `${id}@example.com` })));
      const results = await Promise.allSettled(
        ids.map((id) => database.createBlog(id, username, 'writer')),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      expect(rejected?.reason).toBeInstanceOf(BlogAddressTakenError);
    } finally {
      for (const id of ids) await database.db.delete(user).where(eq(user.id, id));
    }
  });
  it('removes a blog only after its artifacts are cleaned and frees the address', async () => {
    const ownerId = randomUUID();
    const nextOwnerId = randomUUID();
    const username = `delete-${ownerId.slice(0, 8)}`;
    try {
      await database.db.insert(user).values([
        { id: ownerId, name: 'Delete blog', email: `${ownerId}@example.com` },
        { id: nextOwnerId, name: 'Reuse address', email: `${nextOwnerId}@example.com` },
      ]);
      const { blog, operation } = await database.createBlog(ownerId, username, 'writer');
      await database.db
        .update(operations)
        .set({ status: 'failed' })
        .where(eq(operations.id, operation.id));
      const artifact = await database.createArtifact(blog.id, 'draft');
      const plan = await database.beginBlogDeletion(ownerId);
      expect(plan?.artifacts.map((item) => item.id)).toEqual([artifact.id]);
      expect((await database.getBlog(blog.id))?.state).toBe('deleting');
      await expect(database.finishBlogDeletion(ownerId, blog.id)).rejects.toThrow(
        'Blog artifacts remain',
      );
      await database.noteBlogDeletionFailure(ownerId, blog.id);
      expect((await database.getBlog(blog.id))?.lastError).toContain('Retry');
      expect((await database.beginBlogDeletion(ownerId))?.artifacts.map((item) => item.id)).toEqual(
        [artifact.id],
      );
      await database.deleteArtifactRecord(artifact.id);
      await database.finishBlogDeletion(ownerId, blog.id);
      expect(await database.getBlog(blog.id)).toBeNull();
      expect(await database.createBlog(nextOwnerId, username, 'writer')).toBeDefined();
    } finally {
      await database.db.delete(user).where(eq(user.id, ownerId));
      await database.db.delete(user).where(eq(user.id, nextOwnerId));
    }
  });
  it('deletes account-owned usage and rate-limit records with the user', async () => {
    const id = randomUUID();
    const rateKeys = [`magic:minute:${id}`, `magic:hour:${id}`];
    await database.db
      .insert(user)
      .values({ id, name: 'Delete account', email: `${id}@example.com` });
    try {
      const { blog, operation } = await database.createBlog(
        id,
        `account-${id.slice(0, 8)}`,
        'writer',
      );
      await database.db
        .update(operations)
        .set({ status: 'failed' })
        .where(eq(operations.id, operation.id));
      await database.db
        .insert(aiDailyUsage)
        .values({ usageDate: '2026-09-16', scope: 'user', subject: id, count: 1 });
      await database.db
        .insert(rateLimit)
        .values(rateKeys.map((key) => ({ id: randomUUID(), key, count: 1, lastRequest: 1 })));
      const plan = await database.beginBlogDeletion(id);
      await database.finishAccountDeletion(id, plan?.blogId ?? null, rateKeys);
      expect(await database.getBlog(blog.id)).toBeNull();
      expect(await database.db.select().from(user).where(eq(user.id, id))).toHaveLength(0);
      expect(
        await database.db.select().from(aiDailyUsage).where(eq(aiDailyUsage.subject, id)),
      ).toHaveLength(0);
      expect(
        await database.db
          .select()
          .from(rateLimit)
          .where(eq(rateLimit.key, rateKeys[0] ?? '')),
      ).toHaveLength(0);
    } finally {
      await database.db.delete(user).where(eq(user.id, id));
    }
  });
  it('prunes expired transient data without touching active or recent records', async () => {
    const id = randomUUID();
    const at = new Date('2000-03-01T12:00:00.000Z');
    await database.db.insert(user).values({ id, name: 'Maintenance', email: `${id}@example.com` });
    try {
      const { blog, operation } = await database.createBlog(
        id,
        `maintenance-${id.slice(0, 8)}`,
        'writer',
      );
      const recentOperationId = randomUUID();
      const activeOperationId = randomUUID();
      await database.db
        .update(operations)
        .set({ status: 'failed', updatedAt: new Date('2000-01-01T00:00:00.000Z') })
        .where(eq(operations.id, operation.id));
      await database.db.insert(operations).values([
        {
          id: recentOperationId,
          userId: id,
          blogId: blog.id,
          type: 'sync',
          status: 'succeeded',
          payload: {},
          updatedAt: new Date('2000-02-29T00:00:00.000Z'),
        },
        {
          id: activeOperationId,
          userId: id,
          blogId: blog.id,
          type: 'sync',
          status: 'queued',
          payload: {},
          updatedAt: new Date('2000-01-01T00:00:00.000Z'),
        },
      ]);
      await database.db.insert(operationOutbox).values([
        { id: randomUUID(), operationId: recentOperationId, payload: {}, dispatchedAt: at },
        { id: randomUUID(), operationId: activeOperationId, payload: {} },
      ]);
      await database.db.insert(previewSessions).values([
        {
          tokenHash: `expired-${id}`,
          userId: id,
          blogId: blog.id,
          expiresAt: new Date('2000-03-01T11:59:59.000Z'),
        },
        { tokenHash: `current-${id}`, userId: id, blogId: blog.id, expiresAt: at },
        {
          tokenHash: `future-${id}`,
          userId: id,
          blogId: blog.id,
          expiresAt: new Date('2000-03-01T12:00:01.000Z'),
        },
      ]);
      await database.db.insert(aiDailyUsage).values([
        { usageDate: '2000-01-30', scope: 'user', subject: id, count: 1 },
        { usageDate: '2000-01-31', scope: 'global', subject: id, count: 1 },
      ]);
      await database.db.insert(rateLimit).values([
        {
          id: randomUUID(),
          key: `old-${id}`,
          count: 1,
          lastRequest: Math.floor(at.getTime() / 1000) - 86_401,
        },
        {
          id: randomUUID(),
          key: `current-${id}`,
          count: 1,
          lastRequest: Math.floor(at.getTime() / 1000) - 86_400,
        },
      ]);

      expect(await database.pruneTransientData(at)).toMatchObject({
        previewSessions: 2,
        operations: 1,
        aiUsage: 1,
        rateLimits: 1,
      });
      expect(await database.getOperation(operation.id)).toBeNull();
      expect(await database.getOperation(recentOperationId)).not.toBeNull();
      expect(await database.getOperation(activeOperationId)).not.toBeNull();
      expect(
        await database.db
          .select()
          .from(operationOutbox)
          .where(eq(operationOutbox.operationId, operation.id)),
      ).toHaveLength(0);
      expect(
        await database.db.select().from(previewSessions).where(eq(previewSessions.blogId, blog.id)),
      ).toHaveLength(1);
      expect(
        await database.db.select().from(aiDailyUsage).where(eq(aiDailyUsage.subject, id)),
      ).toHaveLength(1);
      expect(
        await database.db
          .select()
          .from(rateLimit)
          .where(eq(rateLimit.key, `current-${id}`)),
      ).toHaveLength(1);
    } finally {
      await database.db.delete(user).where(eq(user.id, id));
      await database.db.delete(rateLimit).where(eq(rateLimit.key, `old-${id}`));
      await database.db.delete(rateLimit).where(eq(rateLimit.key, `current-${id}`));
    }
  });
});

describe.skipIf(!url)('operation crash recovery', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const users: string[] = [];
  const expired = new Date('2000-01-01T00:00:00Z');
  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
  });
  afterEach(async () => {
    for (const id of users.splice(0)) await database.db.delete(user).where(eq(user.id, id));
  });
  afterAll(async () => {
    await database.close();
  });
  async function fixture() {
    const id = randomUUID();
    users.push(id);
    await database.db
      .insert(user)
      .values({ id, name: 'Recovery test', email: `${id}@example.com` });
    return database.createBlog(id, `recovery-${id.slice(0, 8)}`, 'writer');
  }
  function executor() {
    const config = loadWorkerConfig({
      DATABASE_URL: url,
      OBJECT_STORE_ENDPOINT: 'http://unused',
      OBJECT_STORE_BUCKET: 'unused',
      OBJECT_STORE_ACCESS_KEY_ID: 'unused',
      OBJECT_STORE_SECRET_ACCESS_KEY: 'unused',
    });
    const artifacts = {
      uploadDirectory: () => Promise.resolve(),
      materializeArtifact: () => Promise.resolve(),
      copyArtifact: () => Promise.resolve(),
      putObject: () => Promise.resolve(),
      listObjects: () => Promise.resolve([]),
      readObject: () => Promise.resolve(null),
      deleteArtifact: () => Promise.resolve(),
    };
    // Never reached: the claim fails before any work.
    return new AppOperationExecutor(database, artifacts, config, {} as V3Runtime);
  }
  it('reopens one crashed delivery and fences all writes from the previous attempt', async () => {
    const { operation, blog } = await fixture();
    const first = await database.claimOperation(operation.id);
    if (!first) throw new Error('Missing first claim');
    const [event] = await pendingOutbox(database, operation.id);
    if (!event) throw new Error('Missing outbox');
    await database.markOutboxDispatched(event.id, event.message.traceId);
    await expect(executor().execute(operation.id)).rejects.toBeInstanceOf(RetryableOperationError);
    await database.db
      .update(operations)
      .set({ leaseExpiresAt: expired })
      .where(eq(operations.id, operation.id));
    expect(
      (
        await Promise.all([
          database.recoverExpiredOperations(),
          database.recoverExpiredOperations(),
        ])
      ).reduce((a, b) => a + b),
    ).toBe(1);
    const [recovered] = await pendingOutbox(database, operation.id);
    expect(recovered?.message.traceId).not.toBe(event.message.traceId);
    // A late ACK from the original dispatcher cannot hide the recovery delivery.
    await database.markOutboxDispatched(event.id, event.message.traceId);
    expect(await pendingOutbox(database, operation.id)).toHaveLength(1);
    const current = await database.claimOperation(operation.id);
    if (!current) throw new Error('Missing recovered claim');
    expect(current.attempts).toBe(2);
    await expect(database.failOperation(first, 'stale failure')).rejects.toBeInstanceOf(
      OperationLeaseLostError,
    );
    await expect(
      database.updateOperationProgress(first, { kind: 'indeterminate' }, 'stale progress'),
    ).rejects.toBeInstanceOf(OperationLeaseLostError);
    const sourceArtifact = await database.createArtifact(blog.id, 'source');
    const draftArtifact = await database.createArtifact(blog.id, 'draft');
    const design = await database.getActiveDesign(blog.id);
    if (!design) throw new Error('Missing initial design');
    const metadata = {
      title: 'Recovered draft',
      description: '',
      author: 'Writer',
      sourceArtifactId: sourceArtifact.id,
      draftArtifactId: draftArtifact.id,
      designRevisionId: design.id,
      contentProfile: {
        postCount: 0,
        tagCount: 0,
        averageLength: 'short' as const,
        codeUsage: 'none' as const,
        imageUsage: 'none' as const,
        mathUsage: 'none' as const,
      },
    };
    await expect(database.completeSyncOperation(first, metadata, {})).rejects.toBeInstanceOf(
      OperationLeaseLostError,
    );
    expect((await database.getBlog(blog.id))?.contentVersion).toBe(0);
    await database.completeSyncOperation(current, metadata, { message: 'done' });
    expect((await database.getBlog(blog.id))?.contentVersion).toBe(1);
    expect(await executor().execute(operation.id)).toEqual({ duplicate: true });
    // An ambiguous post-commit error cannot schedule the now-live artifact for deletion.
    await database.markArtifactCleanup(draftArtifact.id);
    expect((await database.getArtifact(draftArtifact.id))?.state).toBe('ready');
  });
  it('keeps progress while storing a partial AI theme, and serves it only while running', async () => {
    const { operation, blog } = await fixture();
    // Any running operation can carry a preview theme; the preview host reads design generations.
    await database.db
      .update(operations)
      .set({ type: 'generate_design' })
      .where(eq(operations.id, operation.id));
    const lease = await database.claimOperation(operation.id);
    if (!lease) throw new Error('Missing claim');
    await database.updateOperationProgress(
      lease,
      { kind: 'indeterminate' },
      'AI is shaping your design…',
    );
    const theme = { ...DEFAULT_DESIGN_V2.theme, appearance: 'dark' };
    await database.updateOperationPreview(lease, theme, 1, 'Applying colors and fonts…');
    expect((await database.getOperation(operation.id))?.result).toMatchObject({
      progress: { kind: 'indeterminate' },
      progressMessage: 'Applying colors and fonts…',
      previewTheme: theme,
      previewSeq: 1,
    });
    expect(await database.getRunningPreviewTheme(blog.id)).toEqual(theme);
    await database.failOperation(lease, 'AI is unavailable');
    expect(await database.getRunningPreviewTheme(blog.id)).toBeUndefined();
    // A worker that lost its lease can't write a late preview.
    await expect(database.updateOperationPreview(lease, theme, 2)).rejects.toBeInstanceOf(
      OperationLeaseLostError,
    );
  });
  it('finishes a sync that found nothing new without replacing the draft', async () => {
    const { operation, blog } = await fixture();
    const first = await database.claimOperation(operation.id);
    if (!first) throw new Error('Missing claim');
    const sourceArtifact = await database.createArtifact(blog.id, 'source');
    const draftArtifact = await database.createArtifact(blog.id, 'draft');
    const design = await database.getActiveDesign(blog.id);
    if (!design) throw new Error('Missing initial design');
    await database.completeSyncOperation(
      first,
      {
        title: 'Writer',
        description: '',
        author: 'Writer',
        sourceArtifactId: sourceArtifact.id,
        draftArtifactId: draftArtifact.id,
        designRevisionId: design.id,
        contentProfile: {
          postCount: 0,
          tagCount: 0,
          averageLength: 'short',
          codeUsage: 'none',
          imageUsage: 'none',
          mathUsage: 'none',
        },
        lastSyncedAt: '2026-01-01T00:00:00.000Z',
      },
      { message: 'done' },
    );
    const again = await database.createSyncOperation(blog.userId, blog.id, {});
    const lease = await database.claimOperation(again.id);
    if (!lease) throw new Error('Missing second claim');
    const current = { sourceArtifactId: sourceArtifact.id, draftArtifactId: draftArtifact.id };
    // A draft that changed meanwhile is not silently kept.
    await expect(
      database.completeUnchangedSyncOperation(
        lease,
        { ...current, draftArtifactId: randomUUID() },
        {},
      ),
    ).rejects.toThrow('Draft changed');
    await database.completeUnchangedSyncOperation(lease, current, {
      message: 'Already up to date',
    });
    const after = await database.getBlog(blog.id);
    expect(after).toMatchObject({ ...current, contentVersion: 1, state: 'ready' });
    expect(Date.parse(after?.lastSyncedAt ?? '')).toBeGreaterThan(Date.parse('2026-01-02'));
    expect((await database.getOperation(again.id))?.status).toBe('succeeded');
    expect((await database.getArtifact(draftArtifact.id))?.state).toBe('ready');
  });
  it('recovers stranded queued tasks and terminates after the execution retry budget', async () => {
    const { operation, blog } = await fixture();
    const [event] = await pendingOutbox(database, operation.id);
    if (!event) throw new Error('Missing outbox');
    await database.markOutboxDispatched(event.id, event.message.traceId);
    await database.db
      .update(operations)
      .set({ updatedAt: expired })
      .where(eq(operations.id, operation.id));
    expect(await database.recoverExpiredOperations()).toBe(1);
    expect((await pendingOutbox(database, operation.id))[0]?.message.traceId).not.toBe(
      event.message.traceId,
    );
    await database.claimOperation(operation.id);
    await database.db
      .update(operations)
      .set({ attempts: MAX_OPERATION_ATTEMPTS, leaseExpiresAt: expired })
      .where(eq(operations.id, operation.id));
    expect(await database.recoverExpiredOperations()).toBe(1);
    expect((await database.getOperation(operation.id))?.status).toBe('failed');
    expect((await database.getBlog(blog.id))?.state).toBe('failed');
    expect(await pendingOutbox(database, operation.id)).toEqual([]);
    expect(await database.claimOperation(operation.id)).toBeNull();
  });
  it.each(['apply_design', 'publish'] as const)(
    'fences %s completion before changing the active draft',
    async (type) => {
      const { operation: syncOperation, blog } = await fixture();
      const syncLease = await database.claimOperation(syncOperation.id);
      if (!syncLease) throw new Error('Missing sync claim');
      const initialDesign = await database.getActiveDesign(blog.id);
      if (!initialDesign) throw new Error('Missing initial design');
      const source = await database.createArtifact(blog.id, 'source');
      const initialDraft = await database.createArtifact(blog.id, 'draft');
      await database.completeSyncOperation(
        syncLease,
        {
          title: 'Writer',
          description: '',
          author: 'Writer',
          sourceArtifactId: source.id,
          draftArtifactId: initialDraft.id,
          designRevisionId: initialDesign.id,
          contentProfile: {
            postCount: 0,
            tagCount: 0,
            averageLength: 'short',
            codeUsage: 'none',
            imageUsage: 'none',
            mathUsage: 'none',
          },
        },
        {},
      );
      let operation;
      if (type === 'apply_design')
        operation = await database.createApplyDesignOperation(
          blog.userId,
          blog.id,
          DEFAULT_DESIGN_V2,
        );
      else {
        const tokenHash = randomUUID();
        await database.createPreviewSession(
          tokenHash,
          blog.userId,
          blog.id,
          '2099-01-01T00:00:00.000Z',
          DEFAULT_DESIGN_V2,
        );
        operation = await database.createPublishOperation(blog.userId, blog.id, tokenHash);
      }
      const first = await database.claimOperation(operation.id);
      if (!first) throw new Error('Missing first claim');
      await database.db
        .update(operations)
        .set({ leaseExpiresAt: expired })
        .where(eq(operations.id, operation.id));
      const current = await database.claimOperation(operation.id);
      if (!current) throw new Error('Missing recovered claim');
      const artifact = await database.createArtifact(
        blog.id,
        type === 'apply_design' ? 'draft' : 'release',
      );
      const complete = (lease: typeof first) =>
        type === 'apply_design'
          ? database.completeDesignOperation(lease, DEFAULT_DESIGN_V2, artifact.id, {})
          : database.completePublishOperation(
              lease,
              artifact.id,
              {
                site: { title: 'Test', description: '', author: 'Writer', language: 'en' },
                posts: [],
              },
              {},
            );
      await expect(complete(first)).rejects.toBeInstanceOf(OperationLeaseLostError);
      expect((await database.getActiveDesign(blog.id))?.id).toBe(initialDesign.id);
      expect(await database.getActiveRelease(blog.id)).toBeNull();
      await complete(current);
      await expect(complete(first)).rejects.toBeInstanceOf(OperationLeaseLostError);
      expect(
        type === 'apply_design'
          ? (await database.listDesignRevisions(blog.id)).length
          : (await database.listReleases(blog.id)).length,
      ).toBe(type === 'apply_design' ? 2 : 1);
    },
  );
  it('snapshots the saved AI base and rejects stale design completion', async () => {
    const { operation: syncOperation, blog } = await fixture();
    const syncLease = await database.claimOperation(syncOperation.id);
    if (!syncLease) throw new Error('Missing sync claim');
    const initial = await database.getActiveDesign(blog.id);
    if (!initial) throw new Error('Missing initial design');
    const source = await database.createArtifact(blog.id, 'source');
    const draft = await database.createArtifact(blog.id, 'draft');
    await database.completeSyncOperation(
      syncLease,
      {
        title: 'Writer',
        description: '',
        author: 'Writer',
        sourceArtifactId: source.id,
        draftArtifactId: draft.id,
        designRevisionId: initial.id,
        contentProfile: {
          postCount: 0,
          tagCount: 0,
          averageLength: 'short',
          codeUsage: 'none',
          imageUsage: 'none',
          mathUsage: 'none',
        },
      },
      {},
    );
    const limits = {
      userDailyLimit: 1000,
      globalDailyLimit: 100_000,
      at: new Date('2026-09-26T00:00:00Z'),
    };
    await expect(
      database.createDesignOperation(blog.userId, blog.id, 'Make it warmer', randomUUID(), limits),
    ).rejects.toThrow('Active design changed before generation');
    const ai = await database.createDesignOperation(
      blog.userId,
      blog.id,
      'Make it warmer',
      initial.id,
      limits,
    );
    expect(ai.payload).toMatchObject({ baseRevisionId: initial.id, baseDesign: initial.config });
    const aiLease = await database.claimOperation(ai.id);
    if (!aiLease) throw new Error('Missing AI claim');
    await database.db
      .update(blogs)
      .set({ contentVersion: sql`${blogs.contentVersion} + 1` })
      .where(eq(blogs.id, blog.id));
    const staleArtifact = await database.createArtifact(blog.id, 'draft');
    await expect(
      database.completeDesignOperation(aiLease, DEFAULT_DESIGN_V2, staleArtifact.id, {}),
    ).rejects.toThrow('Draft changed before design completion');
    expect((await database.getActiveDesign(blog.id))?.id).toBe(initial.id);
    expect((await database.getBlog(blog.id))?.draftArtifactId).toBe(draft.id);
  });
  it('keeps serving the current ready draft for a presentation-only design', async () => {
    const { operation: syncOperation, blog } = await fixture();
    const syncLease = await database.claimOperation(syncOperation.id);
    if (!syncLease) throw new Error('Missing sync claim');
    const initial = await database.getActiveDesign(blog.id);
    if (!initial) throw new Error('Missing initial design');
    const source = await database.createArtifact(blog.id, 'source');
    const draft = await database.createArtifact(blog.id, 'draft');
    await database.completeSyncOperation(
      syncLease,
      {
        title: 'Writer',
        description: '',
        author: 'Writer',
        sourceArtifactId: source.id,
        draftArtifactId: draft.id,
        designRevisionId: initial.id,
        contentProfile: {
          postCount: 0,
          tagCount: 0,
          averageLength: 'short',
          codeUsage: 'none',
          imageUsage: 'none',
          mathUsage: 'none',
        },
      },
      {},
    );
    const next = structuredClone(DEFAULT_DESIGN_V2);
    next.theme.typography.scale = 'large';
    const apply = await database.createApplyDesignOperation(blog.userId, blog.id, next);
    const lease = await database.claimOperation(apply.id);
    if (!lease) throw new Error('Missing apply claim');
    // Only the blog's current draft may be reused; any other artifact is refused.
    const other = await database.createArtifact(blog.id, 'draft');
    await expect(
      database.completeDesignOperation(lease, next, other.id, {}, { reuseDraft: true }),
    ).rejects.toThrow('Current draft artifact not found');
    const revision = await database.completeDesignOperation(
      lease,
      next,
      draft.id,
      {},
      { reuseDraft: true },
    );
    const updated = await database.getBlog(blog.id);
    expect(updated?.draftArtifactId).toBe(draft.id);
    expect(updated?.draftDesignRevisionId).toBe(revision.id);
    expect((await database.getActiveDesign(blog.id))?.id).toBe(revision.id);
    expect((await database.getArtifact(draft.id))?.state).toBe('ready');
  });
  it('runs the deployment smoke fixture through real DB execution and removes it afterwards', async () => {
    let operationId = '';
    const request: typeof fetch = async (_input, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 404 });
      if (typeof init?.body !== 'string') throw new Error('Missing task body');
      const { task } = JSON.parse(init.body) as { task: { httpRequest: { body: string } } };
      const body = Buffer.from(task.httpRequest.body, 'base64').toString();
      operationId = (JSON.parse(body) as { operationId: string }).operationId;
      // The smoke operation never gets an outbox row, so only this explicit task can run it.
      // Scope the check to this operation: other test files share the database in parallel.
      expect(
        await database.db
          .select({ id: operationOutbox.id })
          .from(operationOutbox)
          .where(eq(operationOutbox.operationId, operationId)),
      ).toEqual([]);
      const response = await handleOperationTask(
        new Request('http://worker/tasks/operations', {
          method: 'POST',
          headers: {
            authorization: 'Bearer test-iam-boundary',
            'x-cloudtasks-queuename': 'operations',
            'content-type': 'application/json',
          },
          body,
        }),
        new CloudTasksRequestVerifier('operations'),
        executor(),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ failed: true });
      return new Response('{}');
    };
    await smokeWorker(
      {
        workerUrl: 'https://worker.run.app',
        queuePath: 'projects/test/locations/region/queues/operations',
        invokerEmail: 'tasks@test',
        accessToken: 'fake',
      },
      database.pool,
      { fetch: request, polls: 1 },
    );
    expect(operationId).not.toBe('');
    expect(await database.getOperation(operationId)).toBeNull();
  });
});

describe.skipIf(!url)('Agent grants and atomic draft admission', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const repository = new AgentRepository(database);
  const ids: string[] = [];
  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
  });
  afterAll(async () => {
    for (const id of ids) {
      await database.db.delete(agentDailyUsage).where(eq(agentDailyUsage.subject, id));
      await database.db.delete(user).where(eq(user.id, id));
    }
    await database.close();
  });
  async function owner() {
    const id = randomUUID();
    ids.push(id);
    await database.db.insert(user).values({ id, name: 'Agent owner', email: `${id}@example.com` });
    return id;
  }
  async function grant(id: string, canPublish = false) {
    const pairing = await repository.createPairing(canPublish);
    await repository.approve(id, pairing.userCode, true);
    const result = await repository.redeem(pairing.deviceCode);
    if (result.status !== 'approved') throw new Error('Expected approval');
    return { pairing, ...result };
  }
  it('limits an anonymous client before shared pairing/poll budgets and isolates another client', async () => {
    const secret = 'test-edge-secret';
    const nonce = randomUUID();
    const client = createHmac('sha256', secret).update(`${nonce}:attacker`).digest('base64url');
    const legitimate = createHmac('sha256', secret)
      .update(`${nonce}:legitimate`)
      .digest('base64url');
    const app = new Hono<{ Variables: AppVariables }>()
      .use('*', requestContext())
      .use('*', edgeIdentity(secret));
    app.route(
      '/api/agent/v1',
      agentRoutes(database, { dispatch: () => Promise.resolve(0) }, 'https://vibelog.org', {
        edgeSharedSecret: secret,
        betterAuthSecret: 'test',
      }),
    );
    app.onError((error, c) => jsonError(c, error));
    const request = (path: string, key: string, body = '{}') => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac('sha256', secret)
        .update(
          ['vibelog-edge-v2', timestamp, 'POST', 'vibelog.org', `/api/agent/v1${path}`, key].join(
            '\n',
          ),
        )
        .digest('base64url');
      return app.request(`/api/agent/v1${path}`, {
        method: 'POST',
        body,
        headers: {
          'Content-Type': 'application/json',
          'x-vibelog-host': 'vibelog.org',
          'x-vibelog-timestamp': timestamp,
          'x-vibelog-client-key': key,
          'x-vibelog-signature-v2': signature,
        },
      });
    };
    const usage = async (key: string) =>
      (
        await database.db
          .select()
          .from(rateLimit)
          .where(eq(rateLimit.key, `agent:${key}`))
      )[0]?.count ?? 0;
    const pairingBefore = await usage('pairing:global');
    for (let i = 0; i < 10; i++) expect((await request('/pairings', client)).status).toBe(201);
    expect((await request('/pairings', client)).status).toBe(429);
    expect(await usage('pairing:global')).toBe(pairingBefore + 10);
    expect((await request('/pairings', legitimate)).status).toBe(201);
    const pollBefore = await usage('poll:global');
    expect((await request('/pairings/token', client, '{}')).status).toBe(400);
    for (let i = 0; i < 59; i++)
      expect(
        (await request('/pairings/token', client, JSON.stringify({ deviceCode: 'a'.repeat(43) })))
          .status,
      ).toBe(410);
    const blocked = await request('/pairings/token', client, '{}');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('60');
    expect(await usage('poll:global')).toBe(pollBefore);
    const pairing = await repository.createPairing();
    const id = await owner();
    await repository.approve(id, pairing.userCode, true);
    expect(
      (
        await request(
          '/pairings/token',
          legitimate,
          JSON.stringify({ deviceCode: pairing.deviceCode }),
        )
      ).status,
    ).toBe(200);
    expect(await usage('poll:global')).toBe(pollBefore + 1);
    // Calling Cloud Run directly cannot rotate a spoofed IP header to bypass the client budget.
    expect(
      (
        await app.request('/api/agent/v1/pairings', {
          method: 'POST',
          headers: { 'cf-connecting-ip': '192.0.2.30', 'x-vibelog-client-key': legitimate },
        })
      ).status,
    ).toBe(401);
  });
  it('self-host client budgets use the socket peer rather than spoofable proxy headers', async () => {
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'http://localhost',
      { betterAuthSecret: randomUUID() },
    );
    const env = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
    for (let i = 0; i < 10; i++)
      expect(
        (
          await router.request(
            '/pairings',
            { method: 'POST', headers: { 'x-forwarded-for': `192.0.2.${String(i)}` } },
            env,
          )
        ).status,
      ).toBe(201);
    expect(
      (
        await router.request(
          '/pairings',
          {
            method: 'POST',
            headers: { 'cf-connecting-ip': '192.0.2.100', 'x-vibelog-client-key': 'b'.repeat(43) },
          },
          env,
        )
      ).status,
    ).toBe(429);
    expect(
      (
        await router.request(
          '/pairings',
          { method: 'POST' },
          { incoming: { socket: { remoteAddress: '127.0.0.2' } } },
        )
      ).status,
    ).toBe(201);
  });
  it('keeps omitted pairing permission draft-only and rejects the retired design envelope', async () => {
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'http://localhost',
      { betterAuthSecret: randomUUID() },
    );
    router.onError((error, c) => jsonError(c, error));
    const created = await router.request(
      '/pairings',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      { incoming: { socket: { remoteAddress: '127.0.0.8' } } },
    );
    expect(created.status).toBe(201);
    const pairing = (await created.json()) as {
      deviceCode: string;
      userCode: string;
      canPublish: boolean;
    };
    expect(pairing.canPublish).toBe(false);
    const id = await owner();
    await repository.approve(id, pairing.userCode, true);
    const approved = await repository.redeem(pairing.deviceCode);
    if (approved.status !== 'approved') throw new Error('Expected approval');
    expect(approved.canPublish).toBe(false);
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${approved.token}`,
    };
    // The retired IR v2 envelope is not a design change.
    const retired = await router.request('/design/validate', {
      method: 'POST',
      headers,
      body: JSON.stringify({ design: DEFAULT_DESIGN_V2 }),
    });
    expect(retired.status).toBe(400);
    expect(await retired.json()).toHaveProperty('error.code', 'invalid_input');
  });
  it('requires explicit approval and redeems a hash-only grant exactly once', async () => {
    const id = await owner();
    const pairing = await repository.createPairing();
    await expect(repository.redeem(pairing.deviceCode)).rejects.toMatchObject({
      code: 'slow_down',
    });
    await database.db
      .update(agentPairings)
      .set({ updatedAt: new Date(Date.now() - 6000) })
      .where(eq(agentPairings.userCode, pairing.userCode));
    expect(await repository.redeem(pairing.deviceCode)).toEqual({ status: 'pending' });
    await repository.approve(id, pairing.userCode, true);
    const result = await repository.redeem(pairing.deviceCode);
    expect(result.status).toBe('approved');
    if (result.status !== 'approved') throw new Error('Expected approval');
    const saved = await repository.grant(result.token);
    expect(saved.userId).toBe(id);
    expect(saved.tokenHash).not.toBe(result.token);
    expect(new Date(result.expiresAt).getTime() - Date.now()).toBeGreaterThan(43190_000);
    await expect(repository.redeem(pairing.deviceCode)).rejects.toMatchObject({
      code: 'pairing_denied',
    });
    await expect(repository.approve(id, pairing.userCode, true)).rejects.toMatchObject({
      code: 'pairing_unavailable',
    });
  });
  it('denial, expiry and owner-only revocation reject authorization', async () => {
    const id = await owner();
    const other = await owner();
    const pairing = await repository.createPairing();
    await repository.approve(id, pairing.userCode, false);
    await expect(repository.redeem(pairing.deviceCode)).rejects.toMatchObject({
      code: 'pairing_denied',
    });
    const approved = await grant(id);
    const saved = await repository.grant(approved.token);
    await repository.revoke(other, saved.id);
    expect((await repository.grant(approved.token)).id).toBe(saved.id);
    await repository.revoke(id, saved.id);
    await expect(repository.grant(approved.token)).rejects.toMatchObject({
      code: 'agent_unauthorized',
    });
    const expired = await grant(id);
    await database.db
      .update(agentGrants)
      .set({ expiresAt: new Date(0) })
      .where(eq(agentGrants.userId, id));
    await expect(repository.grant(expired.token)).rejects.toMatchObject({
      code: 'agent_unauthorized',
    });
    await database.db
      .update(agentPairings)
      .set({ expiresAt: new Date(0) })
      .where(eq(agentPairings.userCode, expired.pairing.userCode));
    await expect(repository.redeem(expired.pairing.deviceCode)).rejects.toMatchObject({
      code: 'pairing_expired',
    });
  });
  it('shows approval outcomes only to their owner and distinguishes request expiry from consumption', async () => {
    const id = await owner();
    const other = await owner();
    const pairing = await repository.createPairing();
    expect(await repository.authorization(other, pairing.userCode)).toMatchObject({
      status: 'pending',
    });
    await repository.approve(id, pairing.userCode, true);
    expect(await repository.authorization(id, pairing.userCode)).toMatchObject({
      status: 'approved',
    });
    expect(await repository.authorization(other, pairing.userCode)).toBeNull();
    await repository.redeem(pairing.deviceCode);
    await database.db
      .update(agentPairings)
      .set({ expiresAt: new Date(0) })
      .where(eq(agentPairings.userCode, pairing.userCode));
    expect(await repository.authorization(id, pairing.userCode)).toMatchObject({
      status: 'consumed',
    });
    expect(await repository.authorization(other, pairing.userCode)).toBeNull();
    const denied = await repository.createPairing();
    await repository.approve(id, denied.userCode, false);
    expect(await repository.authorization(id, denied.userCode)).toMatchObject({ status: 'denied' });
    expect(await repository.authorization(other, denied.userCode)).toBeNull();
    const expired = await repository.createPairing();
    await database.db
      .update(agentPairings)
      .set({ expiresAt: new Date(0) })
      .where(eq(agentPairings.userCode, expired.userCode));
    expect(await repository.authorization(id, expired.userCode)).toMatchObject({
      status: 'expired',
    });
    const unredeemed = await repository.createPairing();
    await repository.approve(id, unredeemed.userCode, true);
    await database.db
      .update(agentPairings)
      .set({ expiresAt: new Date(0) })
      .where(eq(agentPairings.userCode, unredeemed.userCode));
    expect(await repository.authorization(id, unredeemed.userCode)).toMatchObject({
      status: 'expired',
    });
  });
  it('distinguishes initial-sync recovery, retained drafts and deleting blogs without rebuilding a ready draft', async () => {
    const id = await owner();
    const approved = await grant(id);
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'https://vibelog.org',
      { betterAuthSecret: 'test-secret' },
    );
    const headers = { Authorization: `Bearer ${approved.token}` };
    const context = async () =>
      (await router.request('/context', { headers })).json() as Promise<unknown>;
    const session = await router.request('/session', { headers });
    expect(session.headers.get('cache-control')).toBe('no-store');
    expect(await session.json()).toEqual({
      permission: 'draft:read-write',
      expiresAt: approved.expiresAt,
      canPublish: false,
    });
    expect(await context()).toMatchObject({
      blog: null,
      sourceReady: false,
      draftReady: false,
      nextActions: [{ action: 'connect' }],
    });
    const input = { username: `resume-${id.slice(0, 8)}`, hackmdUsername: 'alice', language: 'en' };
    const { blog, operation } = await database.createBlog(id, input.username, input.hackmdUsername);
    expect(await context()).toMatchObject({
      blog: { state: 'syncing' },
      sourceReady: false,
      draftReady: false,
      operationId: operation.id,
      nextActions: [{ action: 'wait', operationId: operation.id }],
    });
    await database.db
      .update(operations)
      .set({ status: 'running' })
      .where(eq(operations.id, operation.id));
    expect(await context()).toMatchObject({
      nextActions: [{ action: 'wait', operationId: operation.id }],
    });
    await database.db
      .update(operations)
      .set({ status: 'failed' })
      .where(eq(operations.id, operation.id));
    await database.db.update(blogs).set({ state: 'failed' }).where(eq(blogs.id, blog.id));
    expect(await context()).toMatchObject({
      blog: { state: 'failed' },
      sourceReady: false,
      draftReady: false,
      operationId: null,
      nextActions: [{ action: 'connect', reason: 'initial_sync_recovery' }],
    });
    const connect = (body = input) =>
      router.request('/connect', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify(body),
      });
    const retry = await connect();
    expect(retry.status).toBe(202);
    const accepted = (await retry.json()) as { operationId: string };
    expect(await context()).toMatchObject({ operationId: accepted.operationId });
    const lease = await database.claimOperation(accepted.operationId);
    if (!lease) throw new Error('Missing sync claim');
    const initial = await database.getActiveDesign(blog.id);
    if (!initial) throw new Error('Missing initial design');
    const source = await database.createArtifact(blog.id, 'source');
    await seedSource(source.id, [{ slug: 'one', title: 'One' }]);
    const draft = await database.createArtifact(blog.id, 'draft');
    await database.completeSyncOperation(
      lease,
      {
        title: 'Writer',
        description: '',
        author: 'Writer',
        sourceArtifactId: source.id,
        draftArtifactId: draft.id,
        designRevisionId: initial.id,
        contentProfile: {
          postCount: 0,
          tagCount: 0,
          averageLength: 'short',
          codeUsage: 'none',
          imageUsage: 'none',
          mathUsage: 'none',
        },
      },
      {},
    );
    // A later failure must not make the existing draft look like a fresh account.
    await database.db.update(blogs).set({ state: 'failed' }).where(eq(blogs.id, blog.id));
    const readyContext = await context();
    expect(readyContext).toMatchObject({
      blog: { state: 'failed' },
      sourceReady: true,
      draftReady: true,
      operationId: null,
      nextActions: ['design', 'identity', 'selection', 'sync', 'open_editor'].map((action) => ({
        action,
      })),
    });
    expect(JSON.stringify(readyContext)).not.toContain(source.id);
    expect(JSON.stringify(readyContext)).not.toContain(draft.id);
    expect(await (await connect()).json()).toEqual({ status: 'unchanged' });
    expect((await connect({ ...input, hackmdUsername: 'other-profile' })).status).toBe(409);
    expect(await database.getActiveOperation(blog.id, id)).toBeNull();
    expect(await database.listDesignRevisions(blog.id)).toHaveLength(1);
    expect(
      (await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)))[0]
        ?.count,
    ).toBe(1);
    // V3 builds the draft from the source alone; without it, the editor must recover.
    await database.db
      .update(blogs)
      .set({ sourceArtifactId: source.id, draftArtifactId: null })
      .where(eq(blogs.id, blog.id));
    expect(await context()).toMatchObject({
      draftReady: true,
      nextActions: (readyContext as { nextActions: unknown }).nextActions,
    });
    await database.db
      .update(blogs)
      .set({ sourceArtifactId: null, draftArtifactId: draft.id })
      .where(eq(blogs.id, blog.id));
    expect(await context()).toMatchObject({
      nextActions: [{ action: 'open_editor', reason: 'draft_recovery_required' }],
    });
    await database.db
      .update(blogs)
      .set({ sourceArtifactId: source.id, draftArtifactId: draft.id })
      .where(eq(blogs.id, blog.id));
    await database.beginBlogDeletion(id);
    expect(await context()).toMatchObject({
      blog: { state: 'deleting' },
      sourceReady: true,
      draftReady: true,
      nextActions: [{ action: 'open_editor', reason: 'deletion_in_progress' }],
    });
    expect((await connect()).status).toBe(409);
  });
  it('serializes duplicate bootstrap and rejects changed payloads without charging twice', async () => {
    const id = await owner();
    const key = randomUUID();
    const body = { username: `agent-${id.slice(0, 8)}` };
    const work = async (db: AppDatabase) =>
      operationResult((await db.createBlog(id, body.username, 'alice')).operation);
    const [first, second] = await Promise.all([
      repository.mutation(id, key, 'connect', body, work),
      repository.mutation(id, key, 'connect', body, work),
    ]);
    expect(first).toEqual(second);
    expect(
      await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
    ).toHaveLength(1);
    expect(
      (await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)))[0]
        ?.count,
    ).toBe(1);
    await expect(
      repository.mutation(id, key, 'connect', { username: 'changed' }, work),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
  it('serializes first-time browser bootstrap behind an agent that already read no blog', async () => {
    const id = await owner();
    const username = `agent-first-${id.slice(0, 8)}`;
    let markLocked: ((pid: number) => void) | undefined;
    let releaseAgent: (() => void) | undefined;
    const locked = new Promise<number>((resolve) => {
      markLocked = resolve;
    });
    const continueAgent = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const agent = repository
      .mutation(id, randomUUID(), 'connect', { username }, async (db, blog) => {
        expect(blog).toBeNull();
        const backend = await db.db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        markLocked?.(backend.rows[0].pid);
        await continueAgent;
        return operationResult((await db.createBlog(id, username, 'alice')).operation);
      })
      .then(
        (result) => result,
        (error: unknown) => error,
      );
    const pid = await locked;
    const browser = database.createBlog(id, `browser-first-${id.slice(0, 8)}`, 'alice').then(
      (result) => result,
      (error: unknown) => error,
    );
    let waiting = false;
    try {
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        waiting = (
          await database.pool.query<{ waiting: boolean }>(
            'select exists (select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as waiting',
            [pid],
          )
        ).rows[0].waiting;
        if (!waiting)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 10);
          });
      }
    } finally {
      releaseAgent?.();
    }
    const [agentResult, browserResult] = await Promise.all([agent, browser]);
    expect(waiting).toBe(true);
    expect(agentResult).toMatchObject({ status: 'accepted' });
    expect(browserResult).toMatchObject({ name: 'BlogAlreadyExistsError' });
    expect((await database.getBlogForUser(id))?.username).toBe(username);
    expect(
      await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
    ).toHaveLength(1);
    expect(
      (await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)))[0]
        ?.count,
    ).toBe(1);
  });
  it('returns an operation conflict instead of 500 when first-time browser bootstrap wins', async () => {
    const id = await owner();
    const approved = await grant(id);
    const username = `browser-wins-${id.slice(0, 8)}`;
    let markLocked: ((pid: number) => void) | undefined;
    let releaseBrowser: (() => void) | undefined;
    const locked = new Promise<number>((resolve) => {
      markLocked = resolve;
    });
    const continueBrowser = new Promise<void>((resolve) => {
      releaseBrowser = resolve;
    });
    const browser = database.transaction(async (db) => {
      const result = await db.createBlog(id, username, 'alice');
      const backend = await db.db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      markLocked?.(backend.rows[0].pid);
      await continueBrowser;
      return result;
    });
    const pid = await locked;
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'https://vibelog.org',
      { betterAuthSecret: 'test-secret' },
    );
    const response = router.request('/connect', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${approved.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify({
        username: `agent-loses-${id.slice(0, 8)}`,
        hackmdUsername: 'alice',
        language: 'en',
      }),
    });
    let waiting = false;
    try {
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        waiting = (
          await database.pool.query<{ waiting: boolean }>(
            'select exists (select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as waiting',
            [pid],
          )
        ).rows[0].waiting;
        if (!waiting)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 10);
          });
      }
    } finally {
      releaseBrowser?.();
    }
    const [created, result] = await Promise.all([browser, response]);
    expect(waiting).toBe(true);
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: { code: 'operation_in_progress' } });
    expect((await database.getBlogForUser(id))?.id).toBe(created.blog.id);
    expect(
      await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
    ).toHaveLength(0);
    expect(
      await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)),
    ).toHaveLength(0);
  });
  it('corrects a failed first sync atomically, rejects stale requests and replays the original operation', async () => {
    const id = await owner();
    const approved = await grant(id);
    const { blog, operation } = await database.createBlog(
      id,
      `wrong-${id.slice(0, 8)}`,
      'wrong-profile',
    );
    await database.db
      .update(operations)
      .set({ status: 'failed' })
      .where(eq(operations.id, operation.id));
    await database.db.update(blogs).set({ state: 'failed' }).where(eq(blogs.id, blog.id));
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'https://vibelog.org',
      { betterAuthSecret: 'test-secret' },
    );
    const headers = {
      Authorization: `Bearer ${approved.token}`,
      'Content-Type': 'application/json',
    };
    const initial = await database.getBlog(blog.id);
    if (!initial) throw new Error('Missing blog');
    const input = {
      username: `fixed-${id.slice(0, 8)}`,
      hackmdUsername: 'wrong-profile',
      language: 'zh-Hant',
      stateVersion: stateVersion(initial),
    };
    const connect = (key: string, body: unknown) =>
      router.request('/connect', {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': key },
        body: JSON.stringify(body),
      });
    // Only a proven owner attaches a HackMD account, so a correction cannot swap it.
    const swapped = await connect(randomUUID(), { ...input, hackmdUsername: 'alice' });
    expect(swapped.status).toBe(409);
    expect(await swapped.json()).toHaveProperty('error.code', 'hackmd_locked');
    const missing = await connect(randomUUID(), { ...input, stateVersion: undefined });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toHaveProperty('error.code', 'state_changed');
    expect(await database.getBlog(blog.id)).toEqual(initial);
    const key = randomUUID();
    const result = await connect(key, input);
    expect(result.status).toBe(202);
    const accepted = (await result.json()) as { operationId: string };
    expect(await (await connect(key, input)).json()).toEqual(accepted);
    expect(await database.getBlog(blog.id)).toMatchObject({
      username: input.username,
      hackmdUsername: 'wrong-profile',
      language: 'zh-Hant',
      state: 'syncing',
      contentVersion: 0,
    });
    expect(await pendingOutbox(database, accepted.operationId)).toHaveLength(1);
    expect(await database.listDesignRevisions(blog.id)).toHaveLength(1);
    expect(
      (await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)))[0]
        ?.count,
    ).toBe(1);
    await database.db
      .update(operations)
      .set({ status: 'failed' })
      .where(eq(operations.id, accepted.operationId));
    await database.db.update(blogs).set({ state: 'failed' }).where(eq(blogs.id, blog.id));
    const stale = await connect(randomUUID(), {
      ...input,
      username: initial.username,
      hackmdUsername: initial.hackmdUsername,
      language: initial.language,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toHaveProperty('error.code', 'state_changed');
    expect((await database.getBlog(blog.id))?.username).toBe(input.username);
    expect(
      await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
    ).toHaveLength(1);
  });
  it('rolls back address collisions without work or quota and serializes browser/agent corrections', async () => {
    const id = await owner();
    const other = await owner();
    const approved = await grant(id);
    const { blog, operation } = await database.createBlog(
      id,
      `repair-${id.slice(0, 8)}`,
      'wrong-profile',
    );
    const taken = `taken-${other.slice(0, 8)}`;
    await database.createBlog(other, taken, 'alice');
    await database.db
      .update(operations)
      .set({ status: 'failed' })
      .where(eq(operations.id, operation.id));
    await database.db.update(blogs).set({ state: 'failed' }).where(eq(blogs.id, blog.id));
    const initial = await database.getBlog(blog.id);
    if (!initial) throw new Error('Missing blog');
    const input = {
      username: taken,
      hackmdUsername: 'wrong-profile',
      language: 'en',
      stateVersion: stateVersion(initial),
    };
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'https://vibelog.org',
      { betterAuthSecret: 'test-secret' },
    );
    const headers = {
      Authorization: `Bearer ${approved.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID(),
    };
    const collision = await router.request('/connect', {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
    });
    expect(collision.status).toBe(409);
    expect(await collision.json()).toHaveProperty('error.code', 'blog_address_taken');
    expect(await database.getBlog(blog.id)).toEqual(initial);
    expect(await database.getActiveOperation(blog.id, id)).toBeNull();
    expect(
      await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
    ).toHaveLength(0);
    expect(
      await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)),
    ).toHaveLength(0);
    const corrected = { ...input, username: `correct-${id.slice(0, 8)}` };
    const [browser, agent] = await Promise.all([
      database.retryInitialSync(id, corrected).then(
        (value) => value,
        (error: unknown) => error,
      ),
      router.request('/connect', {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': randomUUID() },
        body: JSON.stringify(corrected),
      }),
    ]);
    expect(
      await database.db
        .select()
        .from(operations)
        .where(and(eq(operations.blogId, blog.id), eq(operations.status, 'queued'))),
    ).toHaveLength(1);
    expect((browser instanceof Error ? 0 : 1) + (agent.status === 202 ? 1 : 0)).toBe(1);
    if (agent.status !== 202) {
      expect(agent.status).toBe(409);
      expect(await agent.json()).toHaveProperty('error.code', 'operation_in_progress');
    }
  });
  it('refuses recovery of a previously successful, partially ready, published or deleting blog', async () => {
    const id = await owner();
    const { blog, operation } = await database.createBlog(id, `locked-${id.slice(0, 8)}`, 'alice');
    await database.db
      .update(operations)
      .set({ status: 'failed' })
      .where(eq(operations.id, operation.id));
    const input = { username: blog.username, hackmdUsername: 'other-profile', language: 'en' };
    for (const condition of [
      { state: 'failed' as const, contentVersion: 1 },
      { contentVersion: 0, sourceArtifactId: randomUUID() },
      { sourceArtifactId: null, draftArtifactId: randomUUID() },
      { draftArtifactId: null, state: 'deleting' as const },
    ]) {
      await database.db.update(blogs).set(condition).where(eq(blogs.id, blog.id));
      const current = await database.getBlog(blog.id);
      if (!current) throw new Error('Missing blog');
      await expect(
        database.retryInitialSync(id, { ...input, stateVersion: stateVersion(current) }),
      ).rejects.toMatchObject({
        code: current.state === 'deleting' ? 'deletion_in_progress' : 'source_locked',
      });
    }
    await database.db
      .update(blogs)
      .set({ state: 'failed', contentVersion: 0, sourceArtifactId: null, draftArtifactId: null })
      .where(eq(blogs.id, blog.id));
    const artifact = await database.createArtifact(blog.id, 'release');
    const design = await database.getActiveDesign(blog.id);
    if (!design) throw new Error('Missing design');
    await database.db.insert(publishedReleases).values({
      id: randomUUID(),
      blogId: blog.id,
      themeRevisionId: design.id,
      contentVersion: 0,
      artifactId: artifact.id,
      active: false,
    });
    const current = await database.getBlog(blog.id);
    if (!current) throw new Error('Missing blog');
    await expect(
      database.retryInitialSync(id, { ...input, stateVersion: stateVersion(current) }),
    ).rejects.toMatchObject({ code: 'source_locked' });
    expect(await database.getActiveOperation(blog.id, id)).toBeNull();
  });
  it('cooperates with concurrent browser admission without blocking its user foreign key', async () => {
    const id = await owner();
    const { blog, operation } = await database.createBlog(
      id,
      `concurrent-${id.slice(0, 8)}`,
      'alice',
    );
    await database.db
      .update(operations)
      .set({ status: 'failed' })
      .where(eq(operations.id, operation.id));
    let markLocked: ((pid: number) => void) | undefined;
    let releaseBrowser: (() => void) | undefined;
    const locked = new Promise<number>((resolve) => {
      markLocked = resolve;
    });
    const continueBrowser = new Promise<void>((resolve) => {
      releaseBrowser = resolve;
    });
    const browserResult = database
      .transaction(async (db) => {
        await db.db.execute(sql`set local lock_timeout = '2s'`);
        await db.db.select().from(blogs).where(eq(blogs.id, blog.id)).for('update');
        const backend = await db.db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        markLocked?.(backend.rows[0].pid);
        await continueBrowser;
        await db.createSyncOperation(id, blog.id, { intent: 'content' });
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    const pid = await locked;
    const agentResult = repository
      .mutation(id, randomUUID(), 'design', { stateVersion: stateVersion(blog) }, () =>
        Promise.resolve({ status: 'unchanged' }),
      )
      .then(
        (result) => result,
        (error: unknown) => error,
      );
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        waiting = (
          await database.pool.query<{ waiting: boolean }>(
            'select exists (select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as waiting',
            [pid],
          )
        ).rows[0].waiting;
        if (!waiting)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 10);
          });
      }
      expect(waiting).toBe(true);
    } finally {
      releaseBrowser?.();
    }
    expect(await browserResult).toBeNull();
    expect(await agentResult).toMatchObject({ code: 'operation_in_progress' });
    expect(
      await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
    ).toHaveLength(0);
  });
  it('rolls back operation, outbox and request record when quota is exhausted', async () => {
    const id = await owner();
    const date = new Date().toISOString().slice(0, 10);
    await database.db.insert(agentDailyUsage).values({ usageDate: date, subject: id, count: 10 });
    const key = randomUUID();
    await expect(
      repository.mutation(id, key, 'connect', {}, async (db) =>
        operationResult((await db.createBlog(id, `quota-${id.slice(0, 8)}`, 'alice')).operation),
      ),
    ).rejects.toMatchObject({ code: 'agent_build_quota_exceeded' });
    expect(await database.getBlogForUser(id)).toBeNull();
    expect(
      await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
    ).toHaveLength(0);
    expect(
      (await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)))[0]
        ?.count,
    ).toBe(10);
  });
  it('rejects stale state and retains no-op request without charging build quota', async () => {
    const id = await owner();
    const { blog, operation } = await database.createBlog(id, `state-${id.slice(0, 8)}`, 'alice');
    await database.db
      .update(operations)
      .set({ status: 'failed' })
      .where(eq(operations.id, operation.id));
    const input = { stateVersion: stateVersion(blog) };
    expect(
      await repository.mutation(id, randomUUID(), 'design', input, () =>
        Promise.resolve({ status: 'unchanged' }),
      ),
    ).toEqual({ status: 'unchanged' });
    expect(
      await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)),
    ).toHaveLength(0);
    await database.db
      .update(blogs)
      .set({ contentVersion: blog.contentVersion + 1 })
      .where(eq(blogs.id, blog.id));
    await expect(
      repository.mutation(id, randomUUID(), 'design', input, () =>
        Promise.resolve({ status: 'unchanged' }),
      ),
    ).rejects.toMatchObject({ code: 'state_changed' });
  });
  it('rolls back admission when the shared global build quota is exhausted', async () => {
    const id = await owner();
    const date = new Date().toISOString().slice(0, 10);
    const condition = and(eq(agentDailyUsage.usageDate, date), eq(agentDailyUsage.subject, '*'));
    const [previous] = await database.db.select().from(agentDailyUsage).where(condition);
    await database.db
      .insert(agentDailyUsage)
      .values({ usageDate: date, subject: '*', count: 50 })
      .onConflictDoUpdate({
        target: [agentDailyUsage.usageDate, agentDailyUsage.subject],
        set: { count: 50 },
      });
    try {
      await expect(
        repository.mutation(id, randomUUID(), 'connect', {}, async (db) =>
          operationResult((await db.createBlog(id, `global-${id.slice(0, 8)}`, 'alice')).operation),
        ),
      ).rejects.toMatchObject({ code: 'agent_build_quota_exceeded' });
      expect(await database.getBlogForUser(id)).toBeNull();
      expect(
        await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)),
      ).toHaveLength(0);
      expect(
        await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id)),
      ).toHaveLength(0);
      expect((await database.db.select().from(agentDailyUsage).where(condition))[0]?.count).toBe(
        50,
      );
    } finally {
      if (previous)
        await database.db.update(agentDailyUsage).set({ count: previous.count }).where(condition);
      else await database.db.delete(agentDailyUsage).where(condition);
    }
  });
  /** A blog synced from a real source artifact, with a grant for its owner. */
  async function syncedFixture(
    prefix: string,
    canPublish = false,
    posts = [
      { slug: 'included', title: 'Included' },
      { slug: 'excluded', title: 'Excluded' },
    ],
  ) {
    const id = await owner();
    const approved = await grant(id, canPublish);
    // Publishing needs a writer who proved the HackMD account; each fixture uses its own.
    const { blog, operation } = await database.createBlog(
      id,
      `${prefix}-${id.slice(0, 8)}`,
      `${prefix}-hackmd-${id.slice(0, 8)}`,
      'en',
      {},
    );
    const lease = await database.claimOperation(operation.id);
    if (!lease) throw new Error('Missing sync claim');
    const initial = await database.getActiveDesign(blog.id);
    if (!initial) throw new Error('Missing design');
    const source = await database.createArtifact(blog.id, 'source');
    await seedSource(source.id, posts.slice(0, 1));
    const draft = await database.createArtifact(blog.id, 'draft');
    await database.completeSyncOperation(
      lease,
      {
        title: 'Writer',
        description: '',
        author: 'Writer',
        sourceArtifactId: source.id,
        draftArtifactId: draft.id,
        designRevisionId: initial.id,
        contentProfile: {
          postCount: posts.length,
          tagCount: 0,
          averageLength: 'short',
          codeUsage: 'none',
          imageUsage: 'none',
          mathUsage: 'none',
        },
        contentManifest: posts.map((post, index) => ({
          ...post,
          publishedAt: '2026-01-01',
          included: index === 0,
          tags: [],
        })),
      },
      {},
    );
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'https://vibelog.org',
      { betterAuthSecret: 'test' },
    );
    const read = async () => {
      const result = await database.getBlog(blog.id);
      if (!result) throw new Error('Missing blog');
      return result;
    };
    const headers = { Authorization: `Bearer ${approved.token}` };
    const get = async (path: string): Promise<unknown> =>
      (await router.request(path, { headers })).json();
    const post = (path: string, body: unknown, key = randomUUID(), token = approved.token) =>
      router.request(path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify(body),
      });
    return { id, blog, source, approved, router, read, get, post };
  }
  it('lets an agent read, validate and save design files against a revision', async () => {
    const f = await syncedFixture('design');
    const context = (await f.get('/context')) as {
      draftReady: boolean;
      design: { revisionId: string; source: string } | null;
    };
    expect(context).toMatchObject({ draftReady: true, design: { source: 'system' } });
    const guide = (await f.get('/design/guide')) as {
      language: string;
      contentSecurityPolicy: string;
      limits: { maxChanges: number };
    };
    expect(guide.language.length).toBeGreaterThan(100);
    expect(guide.contentSecurityPolicy).toContain("default-src 'none'");
    expect(guide.limits.maxChanges).toBeGreaterThan(0);
    const design = (await f.get('/design')) as {
      revisionId: string;
      files: Record<string, string>;
    };
    expect(design.revisionId).toBe(context.design?.revisionId);
    const theme = design.files['styles/theme.css'];
    if (!theme) throw new Error('Missing theme');
    const marker = ':root { --agent-marker: 1; }';
    const changes = [{ type: 'write', path: 'styles/theme.css', content: `${theme}\n${marker}\n` }];

    // Validation renders against the blog's content and saves nothing.
    const valid = await f.post('/design/validate', { baseRevisionId: design.revisionId, changes });
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ valid: true });
    const conflict = await f.post('/design/validate', {
      baseRevisionId: design.revisionId,
      changes: [
        { type: 'replace', path: 'styles/theme.css', oldText: 'no such text', newText: '' },
      ],
    });
    expect(conflict.status).toBe(422);
    expect(await conflict.json()).toMatchObject({ valid: false });
    const broken = await f.post('/design/validate', {
      baseRevisionId: design.revisionId,
      changes: [{ type: 'write', path: 'templates/home.liquid', content: '{% if %}' }],
    });
    expect(broken.status).toBe(422);
    const brokenBody = (await broken.json()) as { diagnostics: { path?: string }[] };
    expect(brokenBody.diagnostics.length).toBeGreaterThan(0);
    expect((await f.get('/design')) as { revisionId: string }).toHaveProperty(
      'revisionId',
      design.revisionId,
    );

    // Saving: invalid changes save nothing; a valid save replays with the same key.
    const stateVersionNow = stateVersion(await f.read());
    const invalid = await f.post('/design', {
      stateVersion: stateVersionNow,
      baseRevisionId: design.revisionId,
      changes: [{ type: 'write', path: 'templates/home.liquid', content: '{% if %}' }],
    });
    expect(invalid.status).toBe(422);
    const key = randomUUID();
    const body = { stateVersion: stateVersionNow, baseRevisionId: design.revisionId, changes };
    const saved = await f.post('/design', body, key);
    expect(saved.status).toBe(200);
    const result = (await saved.json()) as { status: string; revisionId: string };
    expect(result.status).toBe('saved');
    expect(await (await f.post('/design', body, key)).json()).toEqual(result);
    const after = (await f.get('/design')) as {
      revisionId: string;
      source: string;
      files: Record<string, string>;
    };
    expect(after).toMatchObject({ revisionId: result.revisionId, source: 'agent' });
    expect(after.files['styles/theme.css']).toContain(marker);
    expect(await f.get('/context')).toHaveProperty('design.source', 'agent');

    // A save against an older revision (say the Studio saved meanwhile) is refused.
    const stale = await f.post('/design', body);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toHaveProperty('error.code', 'state_changed');
    // Design work never charges the daily quota or queues an operation.
    expect(
      await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, f.id)),
    ).toHaveLength(0);
    expect(await database.getActiveOperation(f.blog.id, f.id)).toBeNull();
  });
  async function publishFixture() {
    const f = await syncedFixture('publish', true);
    const draftOnly = await grant(f.id);
    const context = (): Promise<unknown> => f.get('/context');
    const publish = (body: unknown, key = randomUUID(), token = f.approved.token) =>
      f.post('/publish', body, key, token);
    /** Runs the publish as the worker would, and returns the live release. */
    const finish = async (operationId: string) => {
      await v3Of(database, 'https://vibelog.org').executor.execute(operationId);
      const live = await database.getActiveRelease(f.blog.id);
      if (!live) throw new Error('Nothing went live');
      return live;
    };
    /** Saves a design change through the agent API, so the draft differs from the live site. */
    const changeDesign = async (marker: string) => {
      const design = (await f.get('/design')) as {
        revisionId: string;
        files: Record<string, string>;
      };
      const response = await f.post('/design', {
        stateVersion: stateVersion(await f.read()),
        baseRevisionId: design.revisionId,
        changes: [
          {
            type: 'write',
            path: 'styles/theme.css',
            content: `${design.files['styles/theme.css'] ?? ''}\n:root { --${marker}: 1; }\n`,
          },
        ],
      });
      expect(response.status).toBe(200);
    };
    return { ...f, draftOnly, context, publish, finish, changeDesign };
  }
  it('finds the live blog behind a HackMD name only once its verified owner publishes', async () => {
    const f = await publishFixture();
    const hackmd = f.blog.hackmdUsername;
    expect(await database.getPublishedHandleByHackmd(hackmd)).toBeNull();
    const result = (await (
      await f.publish({ stateVersion: stateVersion(await f.read()) })
    ).json()) as { operationId: string };
    await f.finish(result.operationId);
    // HackMD names are case-insensitive.
    expect(await database.getPublishedHandleByHackmd(hackmd.toUpperCase())).toBe(f.blog.username);
    await database.db.update(blogs).set({ hackmdVerifiedAt: null }).where(eq(blogs.id, f.blog.id));
    expect(await database.getPublishedHandleByHackmd(hackmd)).toBeNull();
    await database.db
      .update(blogs)
      .set({ hackmdVerifiedAt: new Date(), state: 'deleting' })
      .where(eq(blogs.id, f.blog.id));
    expect(await database.getPublishedHandleByHackmd(hackmd)).toBeNull();
  });
  it('reports exact counts and publication state, replays publish and never charges build quota', async () => {
    const f = await publishFixture();
    expect(await f.context()).toMatchObject({
      canPublish: true,
      publication: { status: 'not_published', publicUrl: null },
      postCounts: { total: 2, selected: 1 },
    });
    const body = { stateVersion: stateVersion(await f.read()) };
    const key = randomUUID();
    const denied = await f.publish(body, key, f.draftOnly.token);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toHaveProperty('error.code', 'publish_permission_required');
    expect(await database.getActiveOperation(f.blog.id, f.id)).toBeNull();
    const responses = await Promise.all([f.publish(body, key), f.publish(body, key)]);
    expect(responses.map((response) => response.status)).toEqual([202, 202]);
    const result = (await responses[0].json()) as { operationId: string };
    expect(await responses[1].json()).toEqual(result);
    expect((await f.publish({ stateVersion: 'x'.repeat(43) }, key)).status).toBe(409);
    expect((await f.publish(body, key, f.draftOnly.token)).status).toBe(403);
    expect(
      await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, f.id)),
    ).toHaveLength(0);
    await f.finish(result.operationId);
    expect(await f.context()).toHaveProperty('publication', {
      status: 'current',
      publicUrl: `https://${f.blog.username}.vibelog.org/`,
    });
    expect(await (await f.publish(body)).json()).toEqual({ status: 'unchanged' });
    expect(await (await f.publish(body, key)).json()).toEqual(result);
    expect(await database.listReleases(f.blog.id)).toHaveLength(1);
    // A design saved after the release is pending until the next publish.
    await f.changeDesign('second');
    expect(await f.context()).toMatchObject({
      publication: { status: 'changes_pending', changes: { designChanged: true } },
    });
    const republish = (await (
      await f.publish({ stateVersion: stateVersion(await f.read()) })
    ).json()) as { operationId: string };
    await f.finish(republish.operationId);
    expect(await f.context()).toHaveProperty('publication.status', 'current');
    expect(await database.listReleases(f.blog.id)).toHaveLength(2);
    await database.db.update(blogs).set({ contentVersion: 2 }).where(eq(blogs.id, f.blog.id));
    const stale = await f.publish(body);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toHaveProperty('error.code', 'state_changed');
  });
  it('tells agents which articles a sync changed since the live release', async () => {
    const f = await publishFixture();
    const first = (await (
      await f.publish({ stateVersion: stateVersion(await f.read()) })
    ).json()) as { operationId: string };
    await f.finish(first.operationId);
    expect(await f.context()).not.toHaveProperty('publication.changes');
    // A sync that brings one new note and a retitled blog, as an agent would see it: new content
    // for V3, and the manifest the dashboard and diff read.
    const next = await database.createArtifact(f.blog.id, 'source');
    await seedSource(next.id, [
      { slug: 'included', title: 'Included' },
      { slug: 'brand-new-note', title: 'A brand new note', date: '2026-11-30' },
    ]);
    const work = join(v3Directory, `import-${randomUUID()}`);
    await v3Artifacts.materializeArtifact(next.id, work);
    const { v3 } = v3Of(database, 'https://vibelog.org');
    const imported = await v3.importSource(f.blog.id, work);
    await v3.content.setCurrent(f.blog.id, imported.id);
    const blog = await f.read();
    await database.db
      .update(blogs)
      .set({
        title: 'Writer, renamed',
        contentVersion: blog.contentVersion + 1,
        contentManifest: [
          ...(blog.contentManifest ?? []),
          {
            title: 'A brand new note',
            slug: 'brand-new-note',
            publishedAt: '2026-11-30',
            included: true,
            tags: [],
          },
        ],
      })
      .where(eq(blogs.id, f.blog.id));
    expect(await f.context()).toHaveProperty('publication', {
      status: 'changes_pending',
      publicUrl: `https://${f.blog.username}.vibelog.org/`,
      changes: {
        articles: { added: 1, updated: 0, removed: 0 },
        added: [{ title: 'A brand new note', slug: 'brand-new-note' }],
        updated: [],
        removed: [],
        details: ['title'],
        designChanged: false,
      },
    });
  });
  it('sends agents to the browser claim and keeps unconfirmed accounts from publishing', async () => {
    const id = await owner();
    const approved = await grant(id);
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'https://vibelog.org',
      { betterAuthSecret: 'test-secret' },
    );
    const connect = await router.request('/connect', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${approved.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify({
        username: `new-${id.slice(0, 8)}`,
        hackmdUsername: 'someone',
        language: 'en',
      }),
    });
    expect(connect.status).toBe(409);
    const body = (await connect.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('claim_required');
    expect(body.error.message).toContain('https://vibelog.org/@someone/edit');
    expect(await database.getBlogForUser(id)).toBeNull();

    const f = await publishFixture();
    await database.db.update(blogs).set({ hackmdVerifiedAt: null }).where(eq(blogs.id, f.blog.id));
    const unconfirmed = await f.publish({ stateVersion: stateVersion(await f.read()) });
    expect(unconfirmed.status).toBe(403);
    expect(await unconfirmed.json()).toHaveProperty('error.code', 'hackmd_verification_required');
    expect(await database.getActiveOperation(f.blog.id, f.id)).toBeNull();
  });
  it('rejects incomplete/deleting drafts and active work, preserving the live release on worker failure', async () => {
    const f = await publishFixture();
    const result = (await (
      await f.publish({ stateVersion: stateVersion(await f.read()) })
    ).json()) as { operationId: string };
    const live = await f.finish(result.operationId);
    await f.changeDesign('next');
    const next = (await (
      await f.publish({ stateVersion: stateVersion(await f.read()) })
    ).json()) as { operationId: string };
    const active = await f.publish({ stateVersion: stateVersion(await f.read()) });
    expect(await active.json()).toHaveProperty('error.code', 'operation_in_progress');
    const lease = await database.claimOperation(next.operationId);
    if (!lease) throw new Error('Missing claim');
    await database.failOperation(lease, 'Synthetic publish failure');
    expect((await database.getActiveRelease(f.blog.id))?.id).toBe(live.id);
    expect(await f.context()).toHaveProperty('publication.status', 'changes_pending');
    // Without V3 content and a source to build it from, there is nothing to publish.
    await database.db.delete(blogV3State).where(eq(blogV3State.blogId, f.blog.id));
    await database.db.update(blogs).set({ sourceArtifactId: null }).where(eq(blogs.id, f.blog.id));
    const incomplete = await f.publish({ stateVersion: stateVersion(await f.read()) });
    expect(incomplete.status).toBe(409);
    expect(await incomplete.json()).toHaveProperty('error.code', 'draft_not_ready');
    await database.db.update(blogs).set({ state: 'deleting' }).where(eq(blogs.id, f.blog.id));
    expect(
      await (await f.publish({ stateVersion: stateVersion(await f.read()) })).json(),
    ).toHaveProperty('error.code', 'deletion_in_progress');
    expect((await database.getActiveRelease(f.blog.id))?.id).toBe(live.id);
  });
  it('serializes browser and agent publish', async () => {
    const f = await publishFixture();
    await f.context();
    const [agent, browser] = await Promise.allSettled([
      f.publish({ stateVersion: stateVersion(await f.read()) }),
      database.createV3PublishOperation(f.id, f.blog.id, { expectedLiveId: null }),
    ]);
    const agentSucceeded = agent.status === 'fulfilled' && agent.value.status === 202;
    expect(Number(agentSucceeded) + Number(browser.status === 'fulfilled')).toBe(1);
    const queued = await database.db
      .select()
      .from(operations)
      .where(and(eq(operations.blogId, f.blog.id), eq(operations.type, 'publish')));
    expect(queued).toHaveLength(1);
  });
  it('keeps old grants draft-only and derives publishing scope only from the saved pairing', async () => {
    const id = await owner();
    const old = await grant(id);
    const pairing = await repository.createPairing(true);
    expect((await repository.grant(old.token)).canPublish).toBe(false);
    expect(await repository.authorization(id, pairing.userCode)).toMatchObject({
      status: 'pending',
      canPublish: true,
    });
    await repository.approve(id, pairing.userCode, true);
    const upgraded = await repository.redeem(pairing.deviceCode);
    if (upgraded.status !== 'approved') throw new Error('Missing grant');
    expect((await repository.grant(upgraded.token)).canPublish).toBe(true);
    expect((await repository.grant(old.token)).canPublish).toBe(false);
    const other = await owner();
    expect(await repository.authorization(other, pairing.userCode)).toBeNull();
    await repository.revoke(other, (await repository.grant(upgraded.token)).id);
    expect((await repository.grant(upgraded.token)).canPublish).toBe(true);
    await repository.revoke(id, (await repository.grant(upgraded.token)).id);
    await expect(repository.grant(upgraded.token)).rejects.toMatchObject({
      code: 'agent_unauthorized',
    });
    const denied = await repository.createPairing(true);
    await repository.approve(id, denied.userCode, false);
    await expect(repository.redeem(denied.deviceCode)).rejects.toMatchObject({
      code: 'pairing_denied',
    });
    const expired = await repository.createPairing(true);
    await database.db
      .update(agentPairings)
      .set({ expiresAt: new Date('2000-01-01') })
      .where(eq(agentPairings.userCode, expired.userCode));
    await expect(repository.redeem(expired.deviceCode)).rejects.toMatchObject({
      code: 'pairing_expired',
    });
    expect((await repository.grant(old.token)).canPublish).toBe(false);
  });
  it('agent router returns JSON for auth/ownership errors and cannot publish or call hosted AI', async () => {
    const id = await owner();
    const other = await owner();
    const approved = await grant(id);
    const { operation } = await database.createBlog(other, `other-${other.slice(0, 8)}`, 'alice');
    const router = agentRoutes(
      database,
      { dispatch: () => Promise.resolve(0) },
      'https://vibelog.org',
      { betterAuthSecret: 'test-secret' },
    );
    router.use('*', requestContext());
    router.onError((error, c) => jsonError(c, error));
    const headers = { Authorization: `Bearer ${approved.token}` };
    expect((await router.request('/context')).status).toBe(401);
    const foreign = await router.request(`/operations/${operation.id}`, { headers });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toHaveProperty('error.code', 'operation_not_found');
    for (const path of ['/generate', '/export', '/delete', '/releases/restore'])
      expect((await router.request(path, { method: 'POST', headers })).status).toBe(404);
    const context = await router.request('/context', { headers });
    expect(context.headers.get('cache-control')).toBe('no-store');
    expect(await context.json()).toMatchObject({
      blog: null,
      editorUrl: 'https://vibelog.org/editor',
    });
    await repository.revoke(id, (await repository.grant(approved.token)).id);
    expect((await router.request('/context', { headers })).status).toBe(401);
  });
  it('daily cleanup expires grants and old requests but retains active operation recovery', async () => {
    const id = await owner();
    const expired = await grant(id);
    const live = await grant(id);
    const at = new Date();
    const old = new Date('2000-01-01T00:00:00Z');
    await database.db
      .update(agentGrants)
      .set({ expiresAt: at })
      .where(eq(agentGrants.id, (await repository.grant(expired.token)).id));
    await database.db
      .update(agentPairings)
      .set({ expiresAt: at })
      .where(eq(agentPairings.userCode, expired.pairing.userCode));
    await database.db
      .insert(agentDailyUsage)
      .values({ subject: id, usageDate: '2000-01-01', count: 1 });
    const { operation } = await database.createBlog(id, `cleanup-${id.slice(0, 8)}`, 'alice');
    await database.db.insert(agentRequests).values([
      {
        userId: id,
        key: 'old-completed',
        requestHash: 'test',
        response: { status: 'unchanged' },
        createdAt: old,
      },
      {
        userId: id,
        key: 'old-pending',
        requestHash: 'test',
        response: { operationId: operation.id },
        operationId: operation.id,
        createdAt: old,
      },
    ]);
    await database.pruneTransientData(at);
    await expect(repository.grant(expired.token)).rejects.toMatchObject({
      code: 'agent_unauthorized',
    });
    expect((await repository.grant(live.token)).userId).toBe(id);
    expect(await repository.authorization(id, expired.pairing.userCode)).toBeNull();
    expect(
      (await database.db.select().from(agentRequests).where(eq(agentRequests.userId, id))).map(
        (row) => row.key,
      ),
    ).toEqual(['old-pending']);
    expect(
      await database.db.select().from(agentDailyUsage).where(eq(agentDailyUsage.subject, id)),
    ).toHaveLength(0);
    expect((await database.getOperation(operation.id))?.status).toBe('queued');
    expect(await pendingOutbox(database, operation.id)).toHaveLength(1);
  });
});

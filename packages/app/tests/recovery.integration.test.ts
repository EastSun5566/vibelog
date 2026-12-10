import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentSourceName, type ContentSource } from '@vibelog/engine';
import { editorialRedesignSteps, scriptedAgentModel } from '@vibelog/engine/testing';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { loadWorkerConfig } from '../src/config.js';
import { AppDatabase, type OperationRecord } from '../src/database.js';
import { AppOperationExecutor } from '../src/jobs.js';
import type { ArtifactStore } from '../src/ports/artifact-store.js';
import { artifacts as artifactTable, operations, user } from '../src/schema.js';
import { createV3Runtime, type V3Runtime } from '../src/v3/runtime.js';
import { createPostgresDraftPointer } from '../src/v3/stores.js';

const url = process.env.TEST_DATABASE_URL;
const THEME = 'styles/theme.css';

const source = (): ContentSource => ({
  name: ContentSourceName.HACKMD,
  getAuthor: () => Promise.resolve({ name: 'Rin', bio: '' }),
  getPosts: () =>
    Promise.resolve({
      posts: [
        {
          id: 'one',
          title: 'Field notes',
          slug: 'field-notes',
          date: '2026-02-01T00:00:00.000Z',
          content: '# Field notes\n\nMoss on the north side.',
          tags: ['walks'],
        },
      ],
    }),
});

/**
 * An artifact store whose uploads stop until released: a worker that hangs or dies mid-upload.
 * Other calls pass through, so the rest of the process keeps working.
 */
function stallingStore(inner: ArtifactStore) {
  let stalled = false;
  let release: () => void = () => undefined;
  let reached: () => void = () => undefined;
  const gate = { reached: new Promise<void>((resolve) => (reached = resolve)) };
  let resume = new Promise<void>((resolve) => (release = resolve));
  const store: ArtifactStore = {
    uploadDirectory: (id, directory) => inner.uploadDirectory(id, directory),
    materializeArtifact: (id, directory) => inner.materializeArtifact(id, directory),
    copyArtifact: (from, to) => inner.copyArtifact(from, to),
    listObjects: (id) => inner.listObjects(id),
    readObject: (id, path) => inner.readObject(id, path),
    deleteArtifact: (id) => inner.deleteArtifact(id),
    async putObject(id, path, body, options) {
      await inner.putObject(id, path, body, options);
      if (stalled) {
        reached();
        await resume;
      }
    },
  };
  return {
    store,
    gate,
    stall() {
      stalled = true;
      resume = new Promise<void>((resolve) => (release = resolve));
    },
    resume() {
      stalled = false;
      release();
    },
  };
}

/**
 * Several processes on one database and one bucket: what happens when they race, when one of
 * them stops in the middle of an operation, and what cleanup leaves behind.
 */
describe.skipIf(!url)('concurrency and crash recovery', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const userId = randomUUID();
  let directory: string;
  let bucket: FilesystemArtifactStore;
  const runtimes: V3Runtime[] = [];
  let blogId: string;
  let config: ReturnType<typeof loadWorkerConfig>;

  const runtime = (artifacts: ArtifactStore, options: { slowModel?: boolean } = {}) => {
    const created = createV3Runtime({
      database,
      artifacts,
      config,
      studioOrigin: config.appOrigin,
      scheduleGenerations: true,
      rendererIsolation: 'inline',
      model: () =>
        scriptedAgentModel(editorialRedesignSteps(), {
          images: false,
          ...(options.slowModel ? { tokensPerSecond: 40 } : {}),
        }),
    });
    runtimes.push(created);
    return created;
  };
  const executorFor = (v3: V3Runtime, artifacts: ArtifactStore) =>
    new AppOperationExecutor(database, artifacts, config, v3, { contentSource: source });
  /** The lease of a running operation runs out, as when its worker died. */
  const expireLease = async (id: string) => {
    await database.db
      .update(operations)
      .set({ leaseExpiresAt: sql`now() - interval '1 minute'` })
      .where(eq(operations.id, id));
  };
  const saveRule = async (v3: V3Runtime, rule: string) => {
    const { session } = await v3.preview.open({ userId, blogId });
    const { result } = await v3.preview.apply(session.id, userId, {
      expectedSequence: session.sequence,
      changes: [
        { type: 'write', path: THEME, content: `${session.files[THEME] ?? ''}\n${rule}\n` },
      ],
    });
    if (!result.ok) throw new Error(result.diagnostics[0]?.message);
    return {
      session,
      save: () => v3.preview.save(session.id, userId, { expectedSequence: session.sequence + 1 }),
    };
  };

  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    directory = await mkdtemp(join(tmpdir(), 'vibelog-recovery-'));
    config = loadWorkerConfig({
      DATABASE_URL: url,
      OBJECT_STORE: 'filesystem',
      OBJECT_STORE_DIRECTORY: join(directory, 'objects'),
      APP_ORIGIN: 'https://vibelog.test',
    });
    bucket = new FilesystemArtifactStore(join(directory, 'objects'));
    await database.db
      .insert(user)
      .values({ id: userId, name: 'Rin', email: `${userId}@example.com` });
    const created = await database.createBlog(userId, `rin-${userId.slice(0, 8)}`, 'rin');
    blogId = created.blog.id;
    const first = runtime(bucket);
    await executorFor(first, bucket).execute(created.operation.id);
    await database.verifyBlogHackmd(userId, blogId, 'rin');
    const blog = await database.getBlog(blogId);
    if (!blog) throw new Error('Blog missing');
    await first.prepare(blog);
  });
  afterAll(async () => {
    for (const item of runtimes) await item.close();
    await database.db.delete(user).where(eq(user.id, userId));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('lets exactly one of two web processes save over the same draft', async () => {
    const [webA, webB] = [runtime(bucket), runtime(bucket)];
    const drafts = createPostgresDraftPointer(database);
    const before = await drafts.get(blogId);
    const a = await saveRule(webA, 'body { color: rgb(1, 0, 0) }');
    const b = await saveRule(webB, 'body { color: rgb(0, 1, 0) }');
    const results = await Promise.allSettled([a.save(), b.save()]);
    const saved = results.filter((item) => item.status === 'fulfilled');
    const refused = results.filter((item) => item.status === 'rejected');
    expect(saved).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({ code: 'draft-changed' });
    const after = await drafts.get(blogId);
    expect(after).not.toBe(before);
    const winner = (saved[0] as PromiseFulfilledResult<{ revision: { id: string } }>).value;
    expect(after).toBe(winner.revision.id);
    // The writer who lost reopens on the winning design and can save again.
    const again = await saveRule(webB, 'main { padding: 1px }');
    const { revision } = await again.save();
    expect(await drafts.get(blogId)).toBe(revision.id);
  });

  it('queues one publish when several requests race', async () => {
    const live = await database.getActiveRelease(blogId);
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        database.createV3PublishOperation(userId, blogId, { expectedLiveId: live?.id ?? null }),
      ),
    );
    const created = attempts.filter(
      (item): item is PromiseFulfilledResult<OperationRecord | null> =>
        item.status === 'fulfilled' && item.value !== null,
    );
    expect(created).toHaveLength(1);
    for (const item of attempts.filter((entry) => entry.status === 'rejected'))
      expect(item.reason).toMatchObject({
        code: 'operation_in_progress',
      });
    const operation = created[0]?.value;
    if (!operation) throw new Error('No operation');
    const v3 = runtime(bucket);
    await executorFor(v3, bucket).execute(operation.id);
    expect((await database.getOperation(operation.id))?.status).toBe('succeeded');
  });

  it('finishes a publish whose worker stopped mid-upload, and keeps the stopped worker from going live', async () => {
    const live = await database.getActiveRelease(blogId);
    await saveRule(runtime(bucket), `body { margin: ${String(Date.now() % 97)}px }`).then((edit) =>
      edit.save(),
    );
    const operation = await database.createV3PublishOperation(userId, blogId, {
      expectedLiveId: live?.id ?? null,
    });
    if (!operation) throw new Error('No operation');

    // Worker A uploads a few files, then stops responding.
    const stalling = stallingStore(bucket);
    const workerA = runtime(stalling.store);
    stalling.stall();
    const runA = executorFor(workerA, stalling.store)
      .execute(operation.id)
      .then(
        () => 'finished',
        (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
      );
    await stalling.gate.reached;
    expect((await database.getOperation(operation.id))?.status).toBe('running');
    expect((await database.getActiveRelease(blogId))?.id).toBe(live?.id);

    // Its lease runs out; recovery queues the operation again and worker B completes it.
    await expireLease(operation.id);
    expect(await database.recoverExpiredOperations()).toBeGreaterThanOrEqual(1);
    const workerB = runtime(bucket);
    await executorFor(workerB, bucket).execute(operation.id);
    const done = await database.getOperation(operation.id);
    expect(done).toMatchObject({ status: 'succeeded', attempts: 2 });
    const published = await database.getActiveRelease(blogId);
    expect(published?.id).toBe(done?.result?.releaseId);
    expect(published?.id).not.toBe(live?.id);

    // Worker A wakes up: it may finish its upload, but it can neither go live nor change the
    // operation's outcome.
    stalling.resume();
    const outcome = await runA;
    expect(outcome).not.toBe('finished');
    expect((await database.getActiveRelease(blogId))?.id).toBe(published?.id);
    expect(await database.getOperation(operation.id)).toMatchObject({
      status: 'succeeded',
      result: done?.result,
    });
  });

  it('marks a generation interrupted when its worker died, and lets the writer start again', async () => {
    const webProcess = runtime(bucket);
    const { session } = await webProcess.preview.open({ userId, blogId });
    const started = await webProcess.generations.start({
      previewSessionId: session.id,
      userId,
      prompt: 'A field-guide look',
    });
    const operation = await database.getActiveOperation(blogId, userId);
    expect(operation).toMatchObject({ type: 'design_generation' });
    if (!operation) throw new Error('No operation');

    // Worker A starts the run with a model so slow it is still going when the worker "dies".
    const workerA = runtime(bucket, { slowModel: true });
    const zombie = executorFor(workerA, bucket)
      .execute(operation.id)
      .then(
        () => 'finished',
        (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
      );
    const draftBefore = await createPostgresDraftPointer(database).get(blogId);
    await expect
      .poll(async () => (await webProcess.generations.get(started.id, userId)).executions, {
        timeout: 10_000,
      })
      .toBe(1);
    await expireLease(operation.id);
    await database.recoverExpiredOperations();

    // Worker B picks it up: a run that already started is not run twice.
    const workerB = runtime(bucket);
    await executorFor(workerB, bucket).execute(operation.id);
    const ended = await webProcess.generations.get(started.id, userId);
    expect(ended).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
    expect((await database.getOperation(operation.id))?.status).toBe('succeeded');

    // Worker A was not dead, only slow. It notices that its run was ended elsewhere and stops
    // without waiting for its model, changing neither the outcome, the event log nor the draft.
    const logged = (await webProcess.generationStore.events(started.id, 0, 1_000)).events;
    const stopping = Date.now();
    expect(await zombie).toBe('Operation lease is no longer owned');
    expect(Date.now() - stopping).toBeLessThan(5_000);
    expect(await webProcess.generations.get(started.id, userId)).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
      finishedAt: ended.finishedAt,
    });
    const { events } = await webProcess.generationStore.events(started.id, 0, 1_000);
    expect(events).toEqual(logged);
    expect(events.at(-1)).toMatchObject({ type: 'session.failed', code: 'interrupted' });
    expect(await createPostgresDraftPointer(database).get(blogId)).toBe(draftBefore);

    // The preview session is free again: the writer can edit and start a new generation.
    expect((await webProcess.preview.get(session.id, userId)).generationId).toBeNull();
    const next = await webProcess.preview.open({ userId, blogId });
    const restarted = await webProcess.generations.start({
      previewSessionId: next.session.id,
      userId,
      prompt: 'Try again',
    });
    expect(restarted.id).not.toBe(started.id);
    await webProcess.generations.cancel(restarted.id, userId);
    const queued = await database.getActiveOperation(blogId, userId);
    if (queued) await executorFor(workerB, bucket).execute(queued.id);
  }, 60_000);

  it('leaves the bucket and the database in agreement after cleanup', async () => {
    // Uploads that never finished are handed to cleanup once they are a day old.
    await database.db
      .update(artifactTable)
      .set({ createdAt: sql`now() - interval '2 days'` })
      .where(eq(artifactTable.blogId, blogId));
    const v3 = runtime(bucket);
    const executor = executorFor(v3, bucket);
    await executor.cleanupPending();

    const rows = await database.db
      .select({ id: artifactTable.id, state: artifactTable.state, readyAt: artifactTable.readyAt })
      .from(artifactTable)
      .where(eq(artifactTable.blogId, blogId));
    const stored = new Set(await readdir(join(directory, 'objects', 'artifacts')).catch(() => []));
    // No files without a record, and every ready record has its files.
    for (const id of stored)
      expect(
        rows.some((row) => row.id === id),
        id,
      ).toBe(true);
    for (const row of rows.filter((item) => item.readyAt))
      expect(stored.has(row.id), `${row.id} ${row.state}`).toBe(true);
    expect(rows.filter((row) => row.state === 'cleanup_pending')).toEqual([]);
    // The live site still serves.
    const live = await database.getActiveRelease(blogId);
    expect(live && (await bucket.listObjects(live.artifactId)).length).toBeGreaterThan(0);
  });
});

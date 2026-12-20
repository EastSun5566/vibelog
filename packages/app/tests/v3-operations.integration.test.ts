import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentSourceName, type ContentSource } from '@vibelog/core';
import { editorialRedesignSteps, scriptedAgentModel } from '@vibelog/core/testing';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { loadWorkerConfig } from '../src/config.js';
import { AppDatabase, type OperationRecord } from '../src/database.js';
import { AppOperationExecutor, TerminalOperationError } from '../src/jobs.js';
import { artifacts as artifactTable, blogV3State, contentSnapshots, user } from '../src/schema.js';
import { createV3Runtime, type V3Runtime } from '../src/v3/runtime.js';

const url = process.env.TEST_DATABASE_URL;
const THEME = 'styles/theme.css';

/** A HackMD account with two public posts; `body` changes the second one. */
function hackmd(state: { body: string }): () => ContentSource {
  return () => ({
    name: ContentSourceName.HACKMD,
    getAuthor: () => Promise.resolve({ name: 'Alice', bio: 'Writes about tea.' }),
    getPosts: () =>
      Promise.resolve({
        posts: [
          {
            id: 'one',
            title: 'First steep',
            slug: 'first-steep',
            date: '2026-01-02T00:00:00.000Z',
            content: '# First steep\n\nGreen tea at 80 °C.\n\n```js\nconsole.log(1);\n```',
            tags: ['tea'],
          },
          {
            id: 'two',
            title: 'Second steep',
            slug: 'second-steep',
            date: '2026-01-03T00:00:00.000Z',
            content: state.body,
          },
        ],
      }),
  });
}

describe.skipIf(!url)('V3 operations', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const userId = randomUUID();
  // Code in both posts: the blog's Blog DNA asks for a wider column (ADR-036).
  const hackmdState = { body: 'Oolong, three times: `steep(3)`.' };
  let directory: string;
  let web: V3Runtime;
  let worker: V3Runtime;
  let executor: AppOperationExecutor;
  let blogId: string;

  const run = async (operation: OperationRecord | null) => {
    if (!operation) throw new Error('No operation was queued');
    await executor.execute(operation.id);
    const done = await database.getOperation(operation.id);
    if (done?.status !== 'succeeded') throw new Error(done?.errorMessage ?? 'Operation failed');
    return done;
  };
  const blog = async () => {
    const found = await database.getBlog(blogId);
    if (!found) throw new Error('Blog missing');
    return found;
  };
  const edit = async (sessionId: string, rule: string) => {
    const session = await web.preview.get(sessionId, userId);
    const { result } = await web.preview.apply(sessionId, userId, {
      expectedSequence: session.sequence,
      changes: [
        { type: 'write', path: THEME, content: `${session.files[THEME] ?? ''}\n${rule}\n` },
      ],
    });
    if (!result.ok) throw new Error(result.diagnostics[0]?.message);
    return web.preview.save(sessionId, userId, { expectedSequence: session.sequence + 1 });
  };
  const releaseCss = async (releaseId: string) => {
    const store = new FilesystemArtifactStore(join(directory, 'objects'));
    const files = await store.listObjects(releaseId);
    const css = files.filter((file) => file.endsWith('.css'));
    const texts = await Promise.all(
      css.map(async (file) => {
        const object = await store.readObject(releaseId, file);
        return object ? new Response(object.body).text() : '';
      }),
    );
    return { files, css: texts.join('\n') };
  };

  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    directory = await mkdtemp(join(tmpdir(), 'vibelog-v3-operations-'));
    const config = loadWorkerConfig({
      DATABASE_URL: url,
      OBJECT_STORE: 'filesystem',
      OBJECT_STORE_DIRECTORY: join(directory, 'objects'),
      APP_ORIGIN: 'https://vibelog.test',
    });
    const artifacts = new FilesystemArtifactStore(join(directory, 'objects'));
    const model = () => scriptedAgentModel(editorialRedesignSteps());
    // Two processes: the web one starts generations and queues them, the worker runs them.
    web = createV3Runtime({
      database,
      artifacts,
      config,
      studioOrigin: config.appOrigin,
      scheduleGenerations: true,
      model,
    });
    worker = createV3Runtime({
      database,
      artifacts,
      config,
      studioOrigin: config.appOrigin,
      scheduleGenerations: false,
      model,
    });
    executor = new AppOperationExecutor(database, artifacts, config, worker, {
      contentSource: hackmd(hackmdState),
    });
    await database.db
      .insert(user)
      .values({ id: userId, name: 'Alice', email: `${userId}@example.com` });
    const created = await database.createBlog(userId, `alice-${userId.slice(0, 8)}`, 'alice');
    blogId = created.blog.id;
    await run(created.operation);
  });
  afterAll(async () => {
    await web.close();
    await worker.close();
    await database.db.delete(user).where(eq(user.id, userId));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('imports content, designs, generates, publishes and restores', async () => {
    // Sync: the posts are a content snapshot, current for the blog; no V2 build ran.
    const synced = await blog();
    expect(synced).toMatchObject({ state: 'ready', author: 'Alice', contentVersion: 1 });
    expect(synced.contentManifest?.map((post) => post.slug).sort()).toEqual([
      'first-steep',
      'second-steep',
    ]);
    const content = await web.content.current(blogId);
    expect(content).toMatchObject({ postCount: 2 });

    // Studio: the first draft has the look its notes suggest, and a manual edit becomes the draft.
    expect(synced.contentProfile).toMatchObject({ codeUsage: 'frequent' });
    await web.prepare(synced);
    const { session } = await web.preview.open({ userId, blogId });
    expect(session.files[THEME]).toContain('--content-width: 52rem;');
    const { revision: manual } = await edit(session.id, 'body { color: rgb(1, 2, 3) }');
    expect(manual.source).toBe('manual');

    // The design agent: started by the web process, run by the worker through the operation.
    const started = await web.generations.start({
      previewSessionId: session.id,
      userId,
      prompt: 'An editorial magazine look',
    });
    const queued = await database.getActiveOperation(blogId, userId);
    expect(queued).toMatchObject({
      type: 'design_generation',
      payload: { generationId: started.id },
    });
    // Nothing else can run on the blog meanwhile.
    await expect(
      database.createV3PublishOperation(userId, blogId, { expectedLiveId: null }),
    ).rejects.toMatchObject({ code: 'operation_in_progress' });
    const generationOperation = await run(queued);
    expect(generationOperation.result).toMatchObject({ generationStatus: 'completed' });
    const generation = await web.generations.get(started.id, userId);
    expect(generation).toMatchObject({ status: 'completed', executions: 1 });
    const { events } = await web.generationStore.events(started.id, 0, 1_000);
    expect(events.at(-1)).toMatchObject({ type: 'session.completed', changed: true });
    const aiRevision = generation.designRevisionId;
    expect(aiRevision).not.toBe(manual.id);

    // Publish: built, validated and uploaded by the worker, then live.
    const first = await run(
      await database.createV3PublishOperation(userId, blogId, { expectedLiveId: null }),
    );
    const firstId = String(first.result?.releaseId);
    expect(first.result).toMatchObject({ message: 'Site published' });
    const firstRelease = await database.getActiveRelease(blogId);
    expect(firstRelease).toMatchObject({
      id: firstId,
      artifactId: firstId,
      designRevisionV3Id: aiRevision,
      contentSnapshotId: content?.id,
    });
    expect(firstRelease?.snapshot?.posts.map((post) => post.slug).sort()).toEqual([
      'first-steep',
      'second-steep',
    ]);
    const published = await releaseCss(firstId);
    expect(published.files).toEqual(
      expect.arrayContaining(['index.html', 'blog/first-steep/index.html']),
    );
    // The release carries the agent's design, built on the manual edit.
    expect(published.css.replaceAll(/\s/gu, '')).toContain('rgb(1,2,3)');
    // Publishing the same content and design again has nothing to do.
    expect(
      await database.createV3PublishOperation(userId, blogId, { expectedLiveId: firstId }),
    ).toBeNull();
    // A publish decided against an outdated live release is refused.
    await expect(
      database.createV3PublishOperation(userId, blogId, { expectedLiveId: null }),
    ).rejects.toMatchObject({ code: 'state_changed' });

    // A content change and another edit, published second.
    hackmdState.body = 'Oolong, four times.';
    await run(await database.createSyncOperation(userId, blogId, { intent: 'content' }));
    const changed = await web.content.current(blogId);
    expect(changed?.id).not.toBe(content?.id);
    const reopened = await web.preview.open({ userId, blogId });
    await edit(reopened.session.id, 'body { color: rgb(4, 5, 6) }');
    const second = await run(
      await database.createV3PublishOperation(userId, blogId, { expectedLiveId: firstId }),
    );
    const secondId = String(second.result?.releaseId);
    const secondCss = (await releaseCss(secondId)).css;
    expect(secondCss.replaceAll(/\s/gu, '')).toContain('rgb(4,5,6)');
    expect((await database.getActiveRelease(blogId))?.contentSnapshotId).toBe(changed?.id);

    // Restore: the first release is live again, exactly as it was uploaded.
    await database.activateExistingRelease(firstId, blogId, secondId);
    expect((await database.getActiveRelease(blogId))?.id).toBe(firstId);
    // Nothing was rebuilt: the files are the ones uploaded for the first release.
    expect(await releaseCss(firstId)).toEqual(published);
    expect(published.css).not.toBe(secondCss);
  }, 120_000);

  it('reports a sync that finds nothing new and keeps the content snapshot', async () => {
    const before = await web.content.current(blogId);
    const done = await run(
      await database.createSyncOperation(userId, blogId, { intent: 'content' }),
    );
    expect(done.result).toMatchObject({ message: 'Already up to date' });
    expect((await web.content.current(blogId))?.id).toBe(before?.id);
  });

  it('fails a publish whose payload is not a V3 publish, without retrying it', async () => {
    const operation = await database.createOperation(userId, blogId, 'publish', {});
    await expect(executor.execute(operation.id)).rejects.toBeInstanceOf(TerminalOperationError);
    expect(await database.getOperation(operation.id)).toMatchObject({
      status: 'failed',
      attempts: 1,
    });
  });

  it('bootstraps V3 content for a blog synced before V3, from its source artifact', async () => {
    const current = await blog();
    await database.db.delete(blogV3State).where(eq(blogV3State.blogId, blogId));
    const fresh = createV3Runtime({
      database,
      artifacts: new FilesystemArtifactStore(join(directory, 'objects')),
      config: loadWorkerConfig({
        DATABASE_URL: url,
        OBJECT_STORE: 'filesystem',
        OBJECT_STORE_DIRECTORY: join(directory, 'objects'),
      }),
      studioOrigin: 'https://vibelog.test',
      scheduleGenerations: false,
    });
    try {
      await fresh.prepare(current);
      expect(await fresh.content.current(blogId)).toMatchObject({ postCount: 2 });
      const { session } = await fresh.preview.open({ userId, blogId });
      expect(session.files[THEME]).toBeTruthy();
    } finally {
      await fresh.close();
    }
  });

  it('hands unreachable content snapshots and abandoned uploads to cleanup after a day', async () => {
    const orphan = await database.createArtifact(blogId, 'content');
    await database.markArtifactReady(orphan.id, blogId, 'content');
    await database.db.insert(contentSnapshots).values({
      id: orphan.id,
      blogId,
      snapshotHash: 'f'.repeat(64),
      artifactId: orphan.id,
      schemaVersion: 1,
      postCount: 0,
      createdAt: new Date(Date.now() - 2 * 24 * 60 * 60_000),
    });
    const abandoned = await database.createArtifact(blogId, 'release');
    await database.db
      .update(artifactTable)
      .set({ createdAt: sql`now() - interval '2 days'` })
      .where(eq(artifactTable.id, abandoned.id));
    const pruned = await database.pruneV3Storage();
    expect(pruned.snapshots).toBeGreaterThanOrEqual(1);
    expect(pruned.uploads).toBeGreaterThanOrEqual(1);
    const states = await database.db
      .select({ id: artifactTable.id, state: artifactTable.state })
      .from(artifactTable)
      .where(eq(artifactTable.blogId, blogId));
    expect(states.find((row) => row.id === orphan.id)?.state).toBe('cleanup_pending');
    expect(states.find((row) => row.id === abandoned.id)?.state).toBe('cleanup_pending');
    // Snapshots something still uses stay.
    expect(await web.content.current(blogId)).not.toBeNull();
  });
});

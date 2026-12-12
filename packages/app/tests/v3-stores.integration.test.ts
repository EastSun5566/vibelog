import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GenerationEndedError,
  closeSearch,
  createContentSnapshot,
  createPreviewSearchCache,
  createPreviewService,
  createRenderer,
  ENGINE_VERSION,
  loadBundledDesign,
  publishSite,
  readSourceArtifact,
  saveDesignRevision,
  type ContentSnapshot,
  type Generation,
  type PreviewSession,
  type Renderer,
} from '@vibelog/core';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { AppDatabase } from '../src/database.js';
import { artifacts as artifactTable, blogs, user } from '../src/schema.js';
import { createContentRepository } from '../src/v3/content.js';
import { createArtifactReleaseStore, createPostgresReleaseRegistry } from '../src/v3/releases.js';
import {
  createPostgresDesignStore,
  createPostgresDraftPointer,
  createPostgresGenerationStore,
  createPostgresPreviewSessionStore,
  decodeSession,
  encodeSession,
} from '../src/v3/stores.js';

const url = process.env.TEST_DATABASE_URL;
const FIXTURE = fileURLToPath(new URL('../../core/fixtures/source', import.meta.url));
const THEME = 'styles/theme.css';

describe.skipIf(!url)('V3 Postgres adapters', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const userId = randomUUID();
  const blogId = randomUUID();
  const otherBlogId = randomUUID();
  let directory: string;
  let artifacts: FilesystemArtifactStore;
  let content: ContentSnapshot;
  let renderer: Renderer;

  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    const suffix = userId.slice(0, 8);
    const otherUser = randomUUID();
    await database.db.insert(user).values([
      { id: userId, name: 'Writer', email: `${userId}@example.com` },
      { id: otherUser, name: 'Other', email: `${otherUser}@example.com` },
    ]);
    await database.db.insert(blogs).values([
      {
        id: blogId,
        userId,
        username: `s3a-${suffix}`,
        hackmdUsername: `s3a-${suffix}`,
        state: 'ready',
      },
      {
        id: otherBlogId,
        userId: otherUser,
        username: `s3b-${suffix}`,
        hackmdUsername: `s3b-${suffix}`,
        state: 'ready',
      },
    ]);
    directory = await mkdtemp(join(tmpdir(), 'vibelog-v3-stores-'));
    artifacts = new FilesystemArtifactStore(join(directory, 'objects'));
    content = await createContentSnapshot(await readSourceArtifact(FIXTURE), {
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    renderer = createRenderer();
  });
  afterAll(async () => {
    await renderer.close();
    await closeSearch();
    await database.db.delete(blogs).where(eq(blogs.id, blogId));
    await database.db.delete(blogs).where(eq(blogs.id, otherBlogId));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  describe('content snapshots', () => {
    it('stores a snapshot once in a content artifact and reads it back', async () => {
      const repository = createContentRepository({ database, artifacts });
      const first = await repository.save(blogId, content);
      const again = await repository.save(blogId, content);
      expect(again.id).toBe(first.id);
      expect(first).toMatchObject({ snapshotHash: content.id, postCount: content.posts.length });
      const [artifact] = await database.db
        .select()
        .from(artifactTable)
        .where(eq(artifactTable.id, first.artifactId));
      expect(artifact).toMatchObject({ kind: 'content', state: 'ready', blogId });
      expect(await artifacts.listObjects(first.artifactId)).toContain('snapshot.json');

      // A fresh repository (another process) reads it from the artifact.
      const other = createContentRepository({ database, artifacts });
      await expect(other.provider.current(blogId)).rejects.toThrow(/no content snapshot/u);
      await other.setCurrent(blogId, first.id);
      expect((await other.provider.current(blogId)).id).toBe(content.id);
      expect((await other.provider.get(blogId, content.id))?.posts).toHaveLength(
        content.posts.length,
      );
      expect(await other.provider.get(otherBlogId, content.id)).toBeNull();
    });

    it('keeps one record when two processes store the same content at once', async () => {
      const [left, right] = await Promise.all([
        createContentRepository({ database, artifacts }).save(otherBlogId, content),
        createContentRepository({ database, artifacts }).save(otherBlogId, content),
      ]);
      expect(left.id).toBe(right.id);
      const rows = await database.db
        .select()
        .from(artifactTable)
        .where(eq(artifactTable.blogId, otherBlogId));
      // The loser's artifact, if there was one, waits for cleanup.
      expect(rows.filter((row) => row.state === 'ready')).toHaveLength(1);
    });
  });

  describe('draft pointer', () => {
    it('moves only from the expected revision', async () => {
      const designs = createPostgresDesignStore(database);
      const drafts = createPostgresDraftPointer(database);
      const workspace = await loadBundledDesign();
      const base = { blogId: otherBlogId, engineVersion: ENGINE_VERSION, prompt: null };
      const a = await saveDesignRevision(designs, {
        ...base,
        workspace,
        parentId: null,
        source: 'system',
      });
      const b = await saveDesignRevision(designs, {
        ...base,
        workspace,
        parentId: a.id,
        source: 'manual',
      });
      expect(b.workspaceHash).toBe(a.workspaceHash);
      expect(await drafts.get(otherBlogId)).toBeNull();
      expect(await drafts.set(otherBlogId, a.id, null)).toBe(true);
      expect(await drafts.set(otherBlogId, b.id, null)).toBe(false);
      expect(await drafts.set(otherBlogId, b.id, a.id)).toBe(true);
      expect(await drafts.set(otherBlogId, a.id, a.id)).toBe(false);
      expect(await drafts.get(otherBlogId)).toBe(b.id);
      expect((await designs.listRevisions(otherBlogId)).map((item) => item.id)).toContain(b.id);
      await expect(
        designs.createRevision({
          ...base,
          blogId,
          parentId: a.id,
          workspaceHash: a.workspaceHash,
          source: 'manual',
        }),
      ).rejects.toMatchObject({ code: 'parent-other-blog' });
      await expect(
        designs.createRevision({
          ...base,
          parentId: null,
          workspaceHash: '0'.repeat(64),
          source: 'manual',
        }),
      ).rejects.toMatchObject({ code: 'workspace-missing' });
    });
  });

  describe('preview sessions', () => {
    it('stores each distinct file once and round-trips the session', async () => {
      const workspace = await loadBundledDesign();
      const state = (sequence: number, extra: string) => ({
        sequence,
        hash: `h${String(sequence)}`,
        workspace: {
          files: { ...workspace.files, [THEME]: `${workspace.files[THEME] ?? ''}${extra}` },
        },
      });
      const session: PreviewSession = {
        id: randomUUID(),
        blogId,
        userId,
        contentSnapshotId: content.id,
        baseDesignRevisionId: randomUUID(),
        baseWorkspaceHash: 'h0',
        state: state(2, '.b{}'),
        recent: [state(0, ''), state(1, '.a{}')],
        currentRoute: '/',
        tokenHash: 'x',
        expiresAt: '2030-01-01T00:00:00.000Z',
        redo: [],
        generationId: null,
        version: 3,
      };
      const stored = encodeSession(session);
      expect(Object.keys(stored.texts)).toHaveLength(Object.keys(workspace.files).length + 2);
      expect(decodeSession(JSON.parse(JSON.stringify(stored)) as typeof stored)).toEqual(session);
    });

    it('replaces a session only at the expected version', async () => {
      const sessions = createPostgresPreviewSessionStore(database);
      const workspace = await loadBundledDesign();
      const session: PreviewSession = {
        id: randomUUID(),
        blogId,
        userId,
        contentSnapshotId: content.id,
        baseDesignRevisionId: randomUUID(),
        baseWorkspaceHash: 'h',
        state: { sequence: 0, hash: 'h', workspace },
        recent: [],
        currentRoute: '/',
        tokenHash: `token-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        redo: [],
        generationId: null,
        version: 0,
      };
      await sessions.create(session);
      expect(await sessions.findByTokenHash(session.tokenHash)).toEqual(session);
      const next = { ...session, currentRoute: '/blog/', version: 1 };
      expect(await sessions.update(next, 0)).toBe(true);
      expect(await sessions.update({ ...session, version: 1 }, 0)).toBe(false);
      expect((await sessions.get(session.id))?.currentRoute).toBe('/blog/');
      expect(await sessions.deleteExpired(new Date(Date.now() + 120_000))).toBeGreaterThanOrEqual(
        1,
      );
      expect(await sessions.get(session.id)).toBeNull();
    });
  });

  describe('generations', () => {
    const generation = (overrides: Partial<Generation> = {}): Generation => ({
      id: randomUUID(),
      blogId,
      ownerId: userId,
      previewSessionId: randomUUID(),
      contentSnapshotId: content.id,
      baseDesignRevisionId: randomUUID(),
      provider: 'faux',
      model: 'scripted',
      prompt: 'Warmer colors',
      engineVersion: ENGINE_VERSION,
      status: 'running',
      createdAt: new Date().toISOString(),
      finishedAt: null,
      designRevisionId: null,
      error: null,
      recoverable: false,
      acceptedRevisionId: null,
      workspaceSequence: null,
      usage: { modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
      metrics: {
        firstActivityMs: null,
        firstPreviewMs: null,
        durationMs: null,
        validationFailures: 0,
      },
      executions: 0,
      ...overrides,
    });

    it('allows one unfinished generation per blog and numbers concurrent events in order', async () => {
      const store = createPostgresGenerationStore(database, { pollMs: 20, maxEvents: 30 });
      const first = generation();
      expect(await store.create(first)).toBe(true);
      expect(await store.create(generation())).toBe(false);
      expect((await store.unfinished()).map((item) => item.id)).toContain(first.id);

      // Another process waits for events while this one appends them concurrently.
      const reader = createPostgresGenerationStore(database, { pollMs: 20 });
      const waited = reader.wait(first.id, 0, { timeoutMs: 5_000 });
      const appended = await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          store.append(first.id, { type: 'assistant.delta', text: String(index) }),
        ),
      );
      await waited;
      expect(appended.map((event) => event.seq).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 40 }, (_, index) => index + 1),
      );
      // Only the newest 30 are kept, and the reader can tell events were dropped.
      const { events, firstSeq } = await reader.events(first.id, 0, 100);
      expect(firstSeq).toBe(11);
      expect(events.map((event) => event.seq)).toEqual(
        Array.from({ length: 30 }, (_, index) => index + 11),
      );
      expect((await reader.events(first.id, 35, 2)).events.map((event) => event.seq)).toEqual([
        36, 37,
      ]);

      const started = Date.now();
      await reader.wait(first.id, 40, { timeoutMs: 100 });
      expect(Date.now() - started).toBeGreaterThanOrEqual(90);

      expect(await reader.cancelRequested(first.id)).toBe(false);
      await reader.requestCancel(first.id);
      expect(await store.cancelRequested(first.id)).toBe(true);

      const finishedAt = new Date(Date.now() - 60_000).toISOString();
      await store.update({ ...first, status: 'cancelled', finishedAt });
      expect((await store.get(first.id))?.status).toBe('cancelled');
      // A stale running copy from another worker does not take it back to running.
      await reader.update({ ...first, status: 'running' });
      expect((await store.get(first.id))?.status).toBe('cancelled');
      // An ended generation takes its terminal event and nothing after it.
      await expect(
        store.append(first.id, { type: 'session.cancelled', recoverable: false }),
      ).resolves.toMatchObject({ seq: 41 });
      await expect(
        reader.append(first.id, { type: 'assistant.delta', text: 'late' }),
      ).rejects.toBeInstanceOf(GenerationEndedError);
      expect((await reader.events(first.id, 40, 10)).events.map((event) => event.type)).toEqual([
        'session.cancelled',
      ]);
      expect(await store.create(generation())).toBe(true);
      expect(await store.prune(new Date().toISOString())).toBeGreaterThanOrEqual(1);
      expect(await store.get(first.id)).toBeNull();
      expect((await store.events(first.id, 0, 10)).firstSeq).toBeNull();
    });
  });

  describe('editing and publishing', () => {
    it('edits a design, publishes two releases and rolls back', async () => {
      const repository = createContentRepository({ database, artifacts });
      const designs = createPostgresDesignStore(database);
      const drafts = createPostgresDraftPointer(database);
      const search = createPreviewSearchCache({ directory: join(directory, 'search') });
      const preview = createPreviewService({
        designs,
        drafts,
        sessions: createPostgresPreviewSessionStore(database),
        content: repository.provider,
        renderer,
        siteUrl: () => 'https://writer.example.com',
        defaultDesign: () => loadBundledDesign(),
        studioOrigin: 'https://app.example.com',
        search,
      });
      const snapshot = await repository.current(blogId);
      if (!snapshot) throw new Error('The first test stores the content');
      const store = createArtifactReleaseStore(database, artifacts);
      const registry = createPostgresReleaseRegistry(database, {
        snapshot: () => ({
          site: { title: 'Writer', description: '', author: 'Writer', language: 'en' },
          posts: [],
        }),
      });

      const publish = async () => {
        const revisionId = await drafts.get(blogId);
        const revision = revisionId ? await designs.getRevision(revisionId) : null;
        const workspace = revision ? await designs.getWorkspace(revision.workspaceHash) : null;
        if (!revision || !workspace) throw new Error('No draft design');
        return publishSite({
          blogId,
          content: await repository.load(snapshot),
          contentSnapshotId: snapshot.id,
          design: workspace,
          designRevisionId: revision.id,
          siteUrl: 'https://writer.example.com',
          store,
          registry,
          renderer,
          newId: randomUUID,
        });
      };

      const { session } = await preview.open({ userId, blogId });
      const css = session.files[THEME] ?? '';
      const { result } = await preview.apply(session.id, userId, {
        expectedSequence: session.sequence,
        changes: [
          { type: 'write', path: THEME, content: `${css}\nbody { color: rgb(1, 2, 3) }\n` },
        ],
      });
      expect(result.ok).toBe(true);
      const { revision } = await preview.save(session.id, userId, { expectedSequence: 1 });
      expect(await drafts.get(blogId)).toBe(revision.id);

      const first = await publish();
      expect(first.previousLiveId).toBeNull();
      expect(await registry.live(blogId)).toBe(first.release.id);
      expect(await registry.get(blogId, first.release.id)).toMatchObject({
        designRevisionId: revision.id,
        contentSnapshotId: snapshot.id,
        files: first.manifest.files.length,
      });
      const objects = await artifacts.listObjects(first.release.id);
      expect(objects).toContain('index.html');
      const releaseRow = await database.getRelease(first.release.id, blogId);
      expect(releaseRow).toMatchObject({ artifactId: first.release.id, active: true });

      const current = await preview.get(session.id, userId);
      await preview.apply(session.id, userId, {
        expectedSequence: current.sequence,
        changes: [
          {
            type: 'replace',
            path: THEME,
            oldText: 'rgb(1, 2, 3)',
            newText: 'rgb(4, 5, 6)',
          },
        ],
      });
      await preview.save(session.id, userId, { expectedSequence: current.sequence + 1 });
      const second = await publish();
      expect(second.previousLiveId).toBe(first.release.id);
      expect(await registry.live(blogId)).toBe(second.release.id);

      // A stale publish loses the compare-and-swap; a rollback is the same swap.
      expect(await registry.activate(blogId, first.release.id, first.release.id)).toBe(false);
      expect(await registry.activate(blogId, first.release.id, second.release.id)).toBe(true);
      expect((await database.getActiveRelease(blogId))?.id).toBe(first.release.id);
    }, 60_000);

    it('leaves nothing behind when a release cannot be uploaded', async () => {
      const failing = new FilesystemArtifactStore(join(directory, 'objects'));
      let writes = 0;
      failing.putObject = async (...args) => {
        writes += 1;
        if (writes > 3) throw new Error('disk full');
        await FilesystemArtifactStore.prototype.putObject.apply(failing, args);
      };
      const store = createArtifactReleaseStore(database, failing);
      const releaseId = randomUUID();
      const file = { path: 'a.html', bytes: 1, sha256: '0', contentType: 'text/html' };
      for (let index = 0; index < 3; index += 1)
        await store.put(
          blogId,
          releaseId,
          { ...file, path: `${String(index)}.html` },
          Buffer.from('x'),
        );
      await expect(store.put(blogId, releaseId, file, Buffer.from('x'))).rejects.toThrow(
        'disk full',
      );
      await store.discard(blogId, releaseId);
      expect(await failing.listObjects(releaseId)).toEqual([]);
      const [row] = await database.db
        .select()
        .from(artifactTable)
        .where(eq(artifactTable.id, releaseId));
      expect(row?.state).toBe('cleanup_pending');
    });
  });
});

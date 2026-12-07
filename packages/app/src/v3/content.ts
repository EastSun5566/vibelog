import { and, eq, isNull } from 'drizzle-orm';
import {
  readContentSnapshot,
  writeContentSnapshot,
  type ContentProvider,
  type ContentSnapshot,
  type ObjectStore,
} from '@vibelog/engine';
import type { AppDatabase } from '../database.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import * as schema from '../schema.js';

/** One artifact's objects as the engine's text object store. */
export function artifactObjectStore(artifacts: ArtifactStore, artifactId: string): ObjectStore {
  return {
    put: (path, body, contentType) => artifacts.putObject(artifactId, path, body, { contentType }),
    async get(path) {
      const object = await artifacts.readObject(artifactId, path);
      return object ? new Response(object.body).text() : null;
    },
  };
}

/** A content snapshot as recorded in `content_snapshots`. */
export interface ContentSnapshotRecord {
  /** The row id: what releases and `blog_v3_state` point at. */
  id: string;
  blogId: string;
  /** The engine's snapshot id (a hash of the content): what preview sessions name. */
  snapshotHash: string;
  artifactId: string;
  postCount: number;
  createdAt: string;
}

const mapRecord = (row: typeof schema.contentSnapshots.$inferSelect): ContentSnapshotRecord => ({
  id: row.id,
  blogId: row.blogId,
  snapshotHash: row.snapshotHash,
  artifactId: row.artifactId,
  postCount: row.postCount,
  createdAt: row.createdAt.toISOString(),
});

export interface ContentRepository {
  /**
   * Stores a snapshot in its own `content` artifact and records it. Storing content the blog
   * already has returns the existing record and writes nothing.
   */
  save(blogId: string, snapshot: ContentSnapshot): Promise<ContentSnapshotRecord>;
  /**
   * Makes a stored snapshot the content the draft and the next publish use. With
   * `onlyIfMissing`, only for a blog that has no current content yet.
   */
  setCurrent(
    blogId: string,
    snapshotId: string,
    options?: { onlyIfMissing?: boolean },
  ): Promise<void>;
  current(blogId: string): Promise<ContentSnapshotRecord | null>;
  byId(blogId: string, id: string): Promise<ContentSnapshotRecord | null>;
  byHash(blogId: string, snapshotHash: string): Promise<ContentSnapshotRecord | null>;
  load(record: ContentSnapshotRecord): Promise<ContentSnapshot>;
  /** The engine's view: snapshots by their hash, the current one per blog. */
  provider: ContentProvider;
}

/**
 * Content snapshots in artifacts, with the few most recently used kept in memory: every preview
 * request renders from one, and they never change once written.
 */
export function createContentRepository(options: {
  database: AppDatabase;
  artifacts: ArtifactStore;
  cacheSize?: number;
}): ContentRepository {
  const { database, artifacts } = options;
  const cacheSize = Math.max(1, options.cacheSize ?? 8);
  const cache = new Map<string, Promise<ContentSnapshot>>();

  const byHash = async (blogId: string, snapshotHash: string) => {
    const [row] = await database.db
      .select()
      .from(schema.contentSnapshots)
      .where(
        and(
          eq(schema.contentSnapshots.blogId, blogId),
          eq(schema.contentSnapshots.snapshotHash, snapshotHash),
        ),
      );
    return row ? mapRecord(row) : null;
  };
  const current = async (blogId: string) => {
    const [row] = await database.db
      .select({ snapshot: schema.contentSnapshots })
      .from(schema.blogV3State)
      .innerJoin(
        schema.contentSnapshots,
        and(
          eq(schema.contentSnapshots.blogId, schema.blogV3State.blogId),
          eq(schema.contentSnapshots.id, schema.blogV3State.contentSnapshotId),
        ),
      )
      .where(eq(schema.blogV3State.blogId, blogId));
    return row ? mapRecord(row.snapshot) : null;
  };
  const load = (record: ContentSnapshotRecord): Promise<ContentSnapshot> => {
    const cached = cache.get(record.artifactId);
    if (cached) {
      cache.delete(record.artifactId);
      cache.set(record.artifactId, cached);
      return cached;
    }
    const loading = readContentSnapshot(artifactObjectStore(artifacts, record.artifactId)).then(
      (snapshot) => {
        if (!snapshot || snapshot.id !== record.snapshotHash)
          throw new Error(`Content snapshot ${record.id} is missing or does not match its record`);
        return snapshot;
      },
    );
    cache.set(record.artifactId, loading);
    loading.catch(() => cache.delete(record.artifactId));
    while (cache.size > cacheSize) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return loading;
  };

  return {
    async save(blogId, snapshot) {
      const existing = await byHash(blogId, snapshot.id);
      if (existing) return existing;
      const artifact = await database.createArtifact(blogId, 'content');
      try {
        await writeContentSnapshot(artifactObjectStore(artifacts, artifact.id), snapshot);
      } catch (cause) {
        await database.markArtifactCleanup(artifact.id);
        throw cause;
      }
      const recorded = await database.transaction(async (scoped) => {
        if (!(await scoped.markArtifactReady(artifact.id, blogId, 'content')))
          throw new Error('The content artifact is not uploading any more');
        const [row] = await scoped.db
          .insert(schema.contentSnapshots)
          .values({
            id: artifact.id,
            blogId,
            snapshotHash: snapshot.id,
            artifactId: artifact.id,
            schemaVersion: snapshot.schemaVersion,
            postCount: snapshot.posts.length,
          })
          .onConflictDoNothing()
          .returning();
        return row ? mapRecord(row) : null;
      });
      if (recorded) {
        cache.set(artifact.id, Promise.resolve(snapshot));
        return recorded;
      }
      // Another process stored the same content first: keep its copy.
      await database.db
        .update(schema.artifacts)
        .set({ state: 'cleanup_pending' })
        .where(eq(schema.artifacts.id, artifact.id));
      const winner = await byHash(blogId, snapshot.id);
      if (!winner) throw new Error('The content snapshot was not recorded');
      return winner;
    },
    async setCurrent(blogId, snapshotId, { onlyIfMissing = false } = {}) {
      const now = new Date();
      await database.db
        .insert(schema.blogV3State)
        .values({ blogId, contentSnapshotId: snapshotId, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.blogV3State.blogId,
          set: { contentSnapshotId: snapshotId, updatedAt: now },
          ...(onlyIfMissing ? { setWhere: isNull(schema.blogV3State.contentSnapshotId) } : {}),
        });
    },
    async byId(blogId, id) {
      const [row] = await database.db
        .select()
        .from(schema.contentSnapshots)
        .where(and(eq(schema.contentSnapshots.blogId, blogId), eq(schema.contentSnapshots.id, id)));
      return row ? mapRecord(row) : null;
    },
    current,
    byHash,
    load,
    provider: {
      async current(blogId) {
        const record = await current(blogId);
        if (!record) throw new Error('The blog has no content snapshot yet');
        return load(record);
      },
      async get(blogId, snapshotHash) {
        const record = await byHash(blogId, snapshotHash);
        return record ? load(record) : null;
      },
    },
  };
}

import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_DESIGN_V2 } from '@vibelog/core';
import { AppDatabase } from '../src/database.js';
import {
  artifacts,
  blogs,
  blogV3State,
  contentSnapshots,
  designRevisionsV3,
  designWorkspaces,
  publishedReleases,
  themeRevisions,
  user,
} from '../src/schema.js';

const url = process.env.TEST_DATABASE_URL;

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The PostgreSQL error code behind a failed query (drizzle wraps the driver's error). */
async function violation(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (cause) {
    let current: unknown = cause;
    while (current && typeof current === 'object') {
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string' && /^\d{5}$/u.test(code)) return code;
      current = (current as { cause?: unknown }).cause;
    }
    throw cause;
  }
  return 'accepted';
}
const FOREIGN_KEY = '23503';
const CHECK = '23514';

describe.skipIf(!url)('V3 schema', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const db = database.db;
  const userId = randomUUID();
  const blogA = randomUUID();
  const blogB = randomUUID();
  const workspace = hash(`workspace-${randomUUID()}`);

  async function addBlog(id: string, name: string) {
    await db.insert(blogs).values({
      id,
      userId,
      username: name,
      hackmdUsername: name,
      state: 'ready',
    });
  }
  async function addRevision(blogId: string, parentId: string | null = null) {
    const id = randomUUID();
    await db.insert(designRevisionsV3).values({
      id,
      blogId,
      parentId,
      workspaceHash: workspace,
      engineVersion: '3.0',
      source: 'system',
    });
    return id;
  }
  async function addSnapshot(blogId: string) {
    const artifactId = randomUUID();
    await db.insert(artifacts).values({
      id: artifactId,
      blogId,
      kind: 'content',
      keyPrefix: `test/${artifactId}`,
      state: 'ready',
    });
    const id = randomUUID();
    await db.insert(contentSnapshots).values({
      id,
      blogId,
      snapshotHash: hash(id),
      artifactId,
      schemaVersion: 1,
      postCount: 3,
    });
    return { id, artifactId };
  }

  beforeAll(async () => {
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    await db.insert(user).values({ id: userId, name: 'Writer', email: `${userId}@example.com` });
    const suffix = userId.slice(0, 8);
    await addBlog(blogA, `v3a-${suffix}`);
    // One blog per user: the second blog needs its own user.
    const otherUser = randomUUID();
    await db
      .insert(user)
      .values({ id: otherUser, name: 'Other', email: `${otherUser}@example.com` });
    await db.insert(blogs).values({
      id: blogB,
      userId: otherUser,
      username: `v3b-${suffix}`,
      hackmdUsername: `v3b-${suffix}`,
      state: 'ready',
    });
    await db.insert(designWorkspaces).values({
      hash: workspace,
      files: { 'manifest.json': '{}' },
      bytes: 2,
    });
  });

  afterAll(async () => {
    await db.delete(blogs).where(eq(blogs.id, blogB));
    await db.delete(blogs).where(eq(blogs.id, blogA));
    await database.close();
  });

  it('keeps a revision chain inside one blog', async () => {
    const first = await addRevision(blogA);
    expect(await violation(addRevision(blogA, first))).toBe('accepted');
    // A revision cannot claim another blog's revision as its parent.
    expect(await violation(addRevision(blogB, first))).toBe(FOREIGN_KEY);
    expect(await violation(addRevision(blogA, randomUUID()))).toBe(FOREIGN_KEY);
  });

  it('requires stored, well-formed workspaces', async () => {
    expect(
      await violation(
        db.insert(designRevisionsV3).values({
          id: randomUUID(),
          blogId: blogA,
          workspaceHash: hash('never stored'),
          engineVersion: '3.0',
          source: 'ai',
        }),
      ),
    ).toBe(FOREIGN_KEY);
    expect(
      await violation(
        db.insert(designWorkspaces).values({ hash: 'not-a-hash', files: {}, bytes: 0 }),
      ),
    ).toBe(CHECK);
    expect(
      await violation(
        db.insert(designWorkspaces).values({ hash: hash('big'), files: {}, bytes: 600_000 }),
      ),
    ).toBe(CHECK);
  });

  it('lets a blog point only at its own snapshot and revision', async () => {
    const own = await addSnapshot(blogA);
    const foreign = await addSnapshot(blogB);
    const revision = await addRevision(blogA);
    expect(
      await violation(
        db.insert(blogV3State).values({ blogId: blogA, contentSnapshotId: foreign.id }),
      ),
    ).toBe(FOREIGN_KEY);
    expect(
      await violation(
        db.insert(blogV3State).values({
          blogId: blogA,
          contentSnapshotId: own.id,
          draftDesignRevisionId: revision,
        }),
      ),
    ).toBe('accepted');
  });

  it('records V3 releases completely and leaves V2 releases as they are', async () => {
    const snapshot = await addSnapshot(blogA);
    const revision = await addRevision(blogA);
    const themeId = randomUUID();
    await db.insert(themeRevisions).values({
      id: themeId,
      blogId: blogA,
      config: DEFAULT_DESIGN_V2,
      description: 'test',
    });
    const release = (values: Partial<typeof publishedReleases.$inferInsert>) =>
      db.insert(publishedReleases).values({
        id: randomUUID(),
        blogId: blogA,
        themeRevisionId: themeId,
        artifactId: snapshot.artifactId,
        ...values,
      });
    expect(await violation(release({}))).toBe('accepted');
    expect(await violation(release({ engineVersion: '3.0' }))).toBe(CHECK);
    expect(
      await violation(
        release({
          engineVersion: '3.0',
          contentSnapshotId: snapshot.id,
          designRevisionV3Id: revision,
        }),
      ),
    ).toBe('accepted');
    const foreign = await addSnapshot(blogB);
    expect(
      await violation(
        release({
          engineVersion: '3.0',
          contentSnapshotId: foreign.id,
          designRevisionV3Id: revision,
        }),
      ),
    ).toBe(FOREIGN_KEY);
  });

  it('accepts content artifacts and still rejects unknown kinds', async () => {
    const id = randomUUID();
    expect(
      await violation(
        db.insert(artifacts).values({
          id,
          blogId: blogA,
          kind: 'bogus' as 'content',
          keyPrefix: `test/${id}`,
          state: 'ready',
        }),
      ),
    ).toBe(CHECK);
  });

  it('removes every V3 row with its blog', async () => {
    const id = randomUUID();
    const otherUser = randomUUID();
    await db
      .insert(user)
      .values({ id: otherUser, name: 'Gone', email: `${otherUser}@example.com` });
    await db.insert(blogs).values({
      id,
      userId: otherUser,
      username: `v3gone-${id.slice(0, 8)}`,
      hackmdUsername: `v3gone-${id.slice(0, 8)}`,
      state: 'ready',
    });
    const first = await addRevision(id);
    await addRevision(id, first);
    const snapshot = await addSnapshot(id);
    await db
      .insert(blogV3State)
      .values({ blogId: id, contentSnapshotId: snapshot.id, draftDesignRevisionId: first });
    await db.delete(blogs).where(eq(blogs.id, id));
    expect(
      await db.select().from(designRevisionsV3).where(eq(designRevisionsV3.blogId, id)),
    ).toEqual([]);
    expect(await db.select().from(contentSnapshots).where(eq(contentSnapshots.blogId, id))).toEqual(
      [],
    );
    expect(await db.select().from(blogV3State).where(eq(blogV3State.blogId, id))).toEqual([]);
    await db.delete(user).where(eq(user.id, otherUser));
  });
});

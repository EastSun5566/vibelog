import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentSourceName, type ContentSource } from '@vibelog/engine';
import { syntheticPost } from '@vibelog/engine/testing';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { loadWorkerConfig } from '../src/config.js';
import { AppDatabase, type OperationRecord } from '../src/database.js';
import { AppOperationExecutor } from '../src/jobs.js';
import { user } from '../src/schema.js';
import { createV3Runtime, type V3Runtime } from '../src/v3/runtime.js';

const url = process.env.TEST_DATABASE_URL;
const POSTS = 1000;
/** A note nested far past the import limits: it must not take the blog's sync down with it. */
const NESTED = 'nested-lists';

const posts = Array.from({ length: POSTS }, (_, index) => {
  const post = syntheticPost(index + 1);
  return {
    id: post.slug,
    slug: post.slug,
    title: post.title,
    date: post.publishedAt,
    tags: post.tags.map((tag) => tag.name),
    content: post.markdown,
  };
});
posts.push({
  id: NESTED,
  slug: NESTED,
  title: 'Nested lists',
  date: '2026-03-01T00:00:00.000Z',
  tags: [],
  // About 1 MB, under the 2 MiB note limit; parsing it would take minutes.
  content: Array.from({ length: 1_000 }, (_, depth) => `${'  '.repeat(depth)}- level`).join('\n'),
});
const source = (): ContentSource => ({
  name: ContentSourceName.HACKMD,
  getAuthor: () => Promise.resolve({ name: 'Mo', bio: '' }),
  getPosts: () => Promise.resolve({ posts }),
});

/** A blog of 1,000 posts through sync, the Studio and publish, as one writer would use it. */
describe.skipIf(!url)('a large blog', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const userId = randomUUID();
  let directory: string;
  let bucket: FilesystemArtifactStore;
  let v3: V3Runtime;
  let executor: AppOperationExecutor;
  let blogId: string;

  const run = async (operation: OperationRecord | null) => {
    if (!operation) throw new Error('No operation was queued');
    await executor.execute(operation.id);
    const done = await database.getOperation(operation.id);
    if (done?.status !== 'succeeded') throw new Error(done?.errorMessage ?? 'Operation failed');
    return done;
  };
  const text = async (artifactId: string, path: string) => {
    const object = await bucket.readObject(artifactId, path);
    return object ? new Response(object.body).text() : null;
  };

  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    directory = await mkdtemp(join(tmpdir(), 'vibelog-large-blog-'));
    const config = loadWorkerConfig({
      DATABASE_URL: url,
      OBJECT_STORE: 'filesystem',
      OBJECT_STORE_DIRECTORY: join(directory, 'objects'),
      APP_ORIGIN: 'https://vibelog.test',
    });
    bucket = new FilesystemArtifactStore(join(directory, 'objects'));
    v3 = createV3Runtime({
      database,
      artifacts: bucket,
      config,
      studioOrigin: config.appOrigin,
      scheduleGenerations: false,
    });
    executor = new AppOperationExecutor(database, bucket, config, v3, { contentSource: source });
    await database.db
      .insert(user)
      .values({ id: userId, name: 'Mo', email: `${userId}@example.com` });
    const created = await database.createBlog(userId, `mo-${userId.slice(0, 8)}`, 'mo');
    blogId = created.blog.id;
    await run(created.operation);
    await database.verifyBlogHackmd(userId, blogId, 'mo');
  }, 120_000);
  afterAll(async () => {
    await v3.close();
    await database.db.delete(user).where(eq(user.id, userId));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('syncs, previews and publishes every post', async () => {
    const content = await v3.content.current(blogId);
    expect(content).toMatchObject({ postCount: POSTS + 1 });
    const blog = await database.getBlog(blogId);
    if (!blog) throw new Error('Blog missing');
    expect(blog.contentManifest).toHaveLength(POSTS + 1);

    // The Studio renders any post, the oldest and the newest, and the pathological note as text.
    await v3.prepare(blog);
    const { token, session } = await v3.preview.open({ userId, blogId });
    const page = async (path: string) => {
      const response = await v3.preview.resolve({
        token,
        sequence: session.sequence,
        path,
        basePath: `/s/${token}/${String(session.sequence)}`,
      });
      if (response.kind !== 'page') throw new Error(`${path}: ${response.kind}`);
      return response;
    };
    for (const slug of [syntheticPost(1).slug, syntheticPost(POSTS).slug])
      expect((await page(`/blog/${slug}/`)).status).toBe(200);
    expect((await page(`/blog/${NESTED}/`)).html).toContain('class="vibe-unformatted"');

    // Publish: every post page, the feeds and sitemap list them, and the search index is there.
    const published = await run(
      await database.createV3PublishOperation(userId, blogId, { expectedLiveId: null }),
    );
    const releaseId = String(published.result?.releaseId);
    const files = new Set(await bucket.listObjects(releaseId));
    const missing = posts.filter((post) => !files.has(`blog/${post.slug}/index.html`));
    expect(missing.map((post) => post.slug)).toEqual([]);
    expect([...files].some((file) => file.startsWith('pagefind/'))).toBe(true);
    const sitemap = [...files].find(
      (file) => /^sitemap.*\.xml$/u.test(file) && file !== 'sitemap-index.xml',
    );
    expect(sitemap).toBeDefined();
    const listed = await text(releaseId, sitemap ?? '');
    expect(posts.filter((post) => !listed?.includes(`/blog/${post.slug}/`))).toEqual([]);
    expect((await database.getActiveRelease(blogId))?.id).toBe(releaseId);
  }, 180_000);
});

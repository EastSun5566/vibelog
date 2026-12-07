import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createContentSnapshot,
  createMemoryPostCache,
  readSourceArtifact,
  type ContentSnapshot,
  type RawContent,
} from '../src/content/index.js';
import {
  ContentStorageError,
  createDirectoryObjectStore,
  createMemoryObjectStore,
  readContentManifest,
  readContentSnapshot,
  SNAPSHOT_MANIFEST_PATH,
  writeContentSnapshot,
} from '../src/content/storage.js';
import { fixtures, fixtureSnapshot } from './helpers.js';

let raw: RawContent;
let snapshot: ContentSnapshot;

beforeAll(async () => {
  raw = await readSourceArtifact(join(fixtures, 'source'));
  snapshot = await fixtureSnapshot();
}, 60_000);

const CREATED_AT = '2026-01-01T00:00:00.000Z';

describe('content snapshot storage', () => {
  it('reads back exactly the snapshot that was written', async () => {
    const store = createMemoryObjectStore();
    await writeContentSnapshot(store, snapshot);
    expect(await readContentSnapshot(store)).toEqual(snapshot);
    expect(store.paths()).toContain(SNAPSHOT_MANIFEST_PATH);
    expect(store.paths().filter((path) => path.startsWith('posts/'))).toHaveLength(
      snapshot.posts.length,
    );
  });

  it('reads the manifest without loading post bodies', async () => {
    const store = createMemoryObjectStore();
    await writeContentSnapshot(store, snapshot);
    const manifest = await readContentManifest(store);
    expect(manifest?.id).toBe(snapshot.id);
    expect(manifest?.posts.map((post) => post.slug)).toEqual(
      snapshot.posts.map((post) => post.slug),
    );
    expect(JSON.stringify(manifest)).not.toContain(snapshot.posts[0]?.html ?? '<never>');
  });

  it('returns null when nothing was written', async () => {
    expect(await readContentSnapshot(createMemoryObjectStore())).toBeNull();
  });

  it('refuses damaged or altered objects instead of trusting them', async () => {
    const store = createMemoryObjectStore();
    const manifest = await writeContentSnapshot(store, snapshot);
    const first = manifest.posts[0];
    if (!first) throw new Error('fixture has no posts');

    const bodyText = (await store.get(first.body)) ?? '';
    await store.put(
      first.body,
      bodyText.replace('</p>', '<script>alert(1)</script></p>'),
      'application/json',
    );
    await expect(readContentSnapshot(store)).rejects.toThrow('does not match its hash');

    await store.put(first.body, bodyText, 'application/json');
    await store.put(
      SNAPSHOT_MANIFEST_PATH,
      JSON.stringify({
        ...manifest,
        posts: [{ ...first, title: 'Changed' }, ...manifest.posts.slice(1)],
      }),
      'application/json',
    );
    await expect(readContentSnapshot(store)).rejects.toThrow('does not match its id');

    await store.put(SNAPSHOT_MANIFEST_PATH, '{"schemaVersion":2}', 'application/json');
    await expect(readContentSnapshot(store)).rejects.toBeInstanceOf(ContentStorageError);
  });

  it('refuses to write a snapshot that does not match its id', async () => {
    await expect(
      writeContentSnapshot(createMemoryObjectStore(), { ...snapshot, syntaxCss: '' }),
    ).rejects.toThrow('does not match its id');
  });

  it('keeps a directory store inside its root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibelog-snapshot-'));
    try {
      const store = createDirectoryObjectStore(join(root, 'snapshot'));
      await writeContentSnapshot(store, snapshot);
      expect(await readContentSnapshot(store)).toEqual(snapshot);
      for (const path of [
        '../escape.json',
        'posts/../../escape.json',
        '/etc/passwd',
        'Posts/x.json',
      ])
        await expect(store.put(path, '{}', 'application/json'), path).rejects.toBeInstanceOf(
          ContentStorageError,
        );
      expect(await store.get('posts/missing.json')).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('incremental content import', () => {
  it('reprocesses only changed posts and produces the same snapshot', async () => {
    const cache = createMemoryPostCache();
    const stats: { processed: number; reused: number }[] = [];
    const onStats = (item: { processed: number; reused: number }) => stats.push(item);

    const first = await createContentSnapshot(raw, { createdAt: CREATED_AT, cache, onStats });
    expect(first).toEqual(snapshot);

    const [changed, ...rest] = raw.posts;
    if (!changed) throw new Error('fixture has no posts');
    const edited: RawContent = {
      ...raw,
      posts: [
        { ...changed, markdown: `${changed.markdown}\n\nOne more paragraph with \`code\`.\n` },
        ...rest,
      ],
    };
    const second = await createContentSnapshot(edited, { createdAt: CREATED_AT, cache, onStats });
    const fresh = await createContentSnapshot(edited, { createdAt: CREATED_AT });

    expect(stats).toEqual([
      { processed: raw.posts.length, reused: 0 },
      { processed: 1, reused: raw.posts.length - 1 },
    ]);
    // A cached import and a full import give the same snapshot, syntax CSS included.
    expect(second).toEqual(fresh);
    expect(second.id).not.toBe(first.id);
  });

  it('shares unchanged post bodies between snapshots in one store', async () => {
    const store = createMemoryObjectStore();
    const [changed, ...rest] = raw.posts;
    if (!changed) throw new Error('fixture has no posts');
    const edited = await createContentSnapshot(
      { ...raw, posts: [{ ...changed, markdown: `${changed.markdown}\n\nEdited.\n` }, ...rest] },
      { createdAt: CREATED_AT },
    );
    await writeContentSnapshot(store, snapshot);
    const before = store.paths().length;
    await writeContentSnapshot(store, edited);
    // One new body; the manifest is replaced in place.
    expect(store.paths().length).toBe(before + 1);
  });
});

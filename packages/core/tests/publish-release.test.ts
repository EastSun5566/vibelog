import { lstat, mkdtemp, readFile, readlink, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import { createDirectoryReleaseHost } from '../src/publisher/directory-host.js';
import {
  createMemoryReleaseRegistry,
  createMemoryReleaseStore,
  publishSite,
  PublishError,
  rollbackRelease,
  type PublishInput,
  type ReleaseRegistry,
  type ReleaseStore,
} from '../src/publisher/publish.js';
import { closeSearch } from '../src/publisher/search.js';
import { createRenderer, type Renderer } from '../src/renderer/renderer.js';
import { SITE, fixtureSnapshot } from './helpers.js';

let content: ContentSnapshot;
let design: DesignWorkspace;
let renderer: Renderer;
let scratch: string;
let ids = 0;

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  renderer = createRenderer({ isolation: 'inline' });
  scratch = await mkdtemp(join(tmpdir(), 'vibelog-engine-publish-release-'));
});

afterAll(async () => {
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
});

function input(
  store: ReleaseStore,
  registry: ReleaseRegistry,
  overrides: Partial<PublishInput> = {},
): PublishInput {
  return {
    blogId: 'blog-a',
    content,
    contentSnapshotId: 'snapshot-1',
    design,
    designRevisionId: 'revision-1',
    siteUrl: SITE,
    store,
    registry,
    renderer,
    newId: () => {
      ids += 1;
      return `release-${String(ids)}`;
    },
    now: () => new Date('2026-12-07T00:00:00Z'),
    ...overrides,
  };
}

async function failure(promise: Promise<unknown>): Promise<PublishError> {
  try {
    await promise;
  } catch (cause) {
    if (cause instanceof PublishError) return cause;
    throw cause;
  }
  throw new Error('Expected the publish to fail');
}

/** A store that records calls and can fail on the nth put. */
function instrumented(failOnPut?: number) {
  const inner = createMemoryReleaseStore();
  const calls = { puts: 0, discards: [] as string[] };
  const store: ReleaseStore = {
    async put(blogId, releaseId, file, body) {
      calls.puts += 1;
      if (calls.puts === failOnPut) throw new Error('upload failed');
      await inner.put(blogId, releaseId, file, body);
    },
    async discard(blogId, releaseId) {
      calls.discards.push(releaseId);
      await inner.discard(blogId, releaseId);
    },
  };
  return { store, inner, calls };
}

describe('publishSite', () => {
  it('uploads, records and activates a validated release', async () => {
    const { store, inner } = instrumented();
    const registry = createMemoryReleaseRegistry();
    const result = await publishSite(input(store, registry));
    expect(await registry.live('blog-a')).toBe(result.release.id);
    expect(result.previousLiveId).toBeNull();
    expect(result.release).toMatchObject({
      blogId: 'blog-a',
      engineVersion: '3.0',
      contentSnapshotId: 'snapshot-1',
      designRevisionId: 'revision-1',
      files: result.manifest.files.length,
      totalBytes: result.manifest.totalBytes,
      createdAt: '2026-12-07T00:00:00.000Z',
    });
    expect(result.release.manifestHash).toMatch(/^[0-9a-f]{64}$/u);
    const uploaded = inner.files('blog-a', result.release.id);
    expect([...(uploaded?.keys() ?? [])].sort()).toEqual(result.manifest.files.map((f) => f.path));
    expect(uploaded?.get('index.html')?.toString('utf8')).toContain('<!DOCTYPE html>');
    // Only the writer's deliberate broken link in the fixture, as a warning.
    expect(result.warnings.map((item) => item.code)).toEqual(['release.broken-article-link']);
  });

  it('uploads nothing when the release does not validate', async () => {
    const { store, calls } = instrumented();
    const registry = createMemoryReleaseRegistry();
    const hiding: DesignWorkspace = {
      files: {
        ...design.files,
        'styles/theme.css': `${design.files['styles/theme.css'] ?? ''}\n.vibe-post-content { display: none }\n`,
      },
    };
    const error = await failure(publishSite(input(store, registry, { design: hiding })));
    expect(error.failure).toBe('invalid');
    expect(error.diagnostics.map((item) => item.code)).toContain('release.content-hidden');
    expect(calls.puts).toBe(0);
    expect(await registry.live('blog-a')).toBeNull();
  });

  it('reports a design that does not compile as invalid', async () => {
    const { store, calls } = instrumented();
    const broken: DesignWorkspace = {
      files: { ...design.files, 'layout.liquid': '<main>{% if %}</main>' },
    };
    const error = await failure(
      publishSite(input(store, createMemoryReleaseRegistry(), { design: broken })),
    );
    expect(error.failure).toBe('invalid');
    expect(error.diagnostics.length).toBeGreaterThan(0);
    expect(calls.puts).toBe(0);
  });

  it('discards a partly uploaded release and leaves the live one in place', async () => {
    const registry = createMemoryReleaseRegistry();
    const first = await publishSite(input(createMemoryReleaseStore(), registry));
    const { store, inner, calls } = instrumented(5);
    const error = await failure(publishSite(input(store, registry)));
    expect(error.failure).toBe('storage');
    expect(calls.discards).toHaveLength(1);
    // Uploads already running finished before the discard, and no new ones started after it.
    const putsAtFailure = calls.puts;
    await new Promise((done) => setTimeout(done, 50));
    expect(calls.puts).toBe(putsAtFailure);
    expect(calls.puts).toBeLessThan(5 + 16);
    expect(inner.files('blog-a', calls.discards[0] ?? '')).toBeUndefined();
    expect(await registry.get('blog-a', calls.discards[0] ?? '')).toBeNull();
    expect(await registry.live('blog-a')).toBe(first.release.id);
  });

  it('refuses a file that changed after validation', async () => {
    const workDir = await mkdtemp(join(scratch, 'work-'));
    const { store, inner, calls } = instrumented();
    const tampering: ReleaseStore = {
      async put(blogId, releaseId, file, body) {
        // The first upload changes a file that is uploaded later.
        if (calls.puts === 0)
          await writeFile(join(workDir, 'site', 'tags', 'index.html'), '<p>changed</p>');
        await store.put(blogId, releaseId, file, body);
      },
      discard: (blogId, releaseId) => store.discard(blogId, releaseId),
    };
    const registry = createMemoryReleaseRegistry();
    const error = await failure(
      publishSite(input(tampering, registry, { workDir, uploadConcurrency: 1 })),
    );
    expect(error.failure).toBe('storage');
    expect(String((error.cause as Error).message)).toMatch(/tags\/index\.html changed/u);
    expect(inner.files('blog-a', calls.discards[0] ?? '')).toBeUndefined();
    expect(await registry.live('blog-a')).toBeNull();
  });

  it('keeps the files when recording fails, and nothing goes live', async () => {
    const { store, inner, calls } = instrumented();
    const memory = createMemoryReleaseRegistry();
    const registry: ReleaseRegistry = {
      ...memory,
      record: () => Promise.reject(new Error('connection lost')),
    };
    const error = await failure(publishSite(input(store, registry)));
    expect(error.failure).toBe('storage');
    expect(calls.discards).toEqual([]);
    expect(calls.puts).toBeGreaterThan(0);
    expect(await memory.live('blog-a')).toBeNull();
    const [releaseId] = [`release-${String(ids)}`];
    expect(inner.files('blog-a', releaseId)?.size).toBe(calls.puts);
  });

  it('does not replace a release that went live after the writer decided to publish', async () => {
    const registry = createMemoryReleaseRegistry();
    const first = await publishSite(input(createMemoryReleaseStore(), registry));
    const second = await publishSite(input(createMemoryReleaseStore(), registry));
    const error = await failure(
      publishSite(
        input(createMemoryReleaseStore(), registry, { expectedLiveId: first.release.id }),
      ),
    );
    expect(error.failure).toBe('conflict');
    expect(await registry.live('blog-a')).toBe(second.release.id);
    // The losing release is recorded, so it can still be made live on purpose.
    expect(error.releaseId).not.toBeNull();
    expect(await registry.get('blog-a', error.releaseId ?? '')).not.toBeNull();
  });

  it('lets exactly one of two racing publishes win', async () => {
    const registry = createMemoryReleaseRegistry();
    const results = await Promise.allSettled([
      publishSite(input(createMemoryReleaseStore(), registry, { expectedLiveId: null })),
      publishSite(input(createMemoryReleaseStore(), registry, { expectedLiveId: null })),
    ]);
    const won = results.filter((item) => item.status === 'fulfilled');
    const lost = results.filter((item) => item.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0]?.reason as PublishError | undefined)?.failure).toBe('conflict');
    expect(await registry.live('blog-a')).toBe(won[0]?.value.release.id);
  });

  it('removes its build directory', async () => {
    const workDir = await mkdtemp(join(scratch, 'work-'));
    await publishSite(
      input(createMemoryReleaseStore(), createMemoryReleaseRegistry(), { workDir }),
    );
    expect(await readdir(workDir)).toEqual([]);
  });
});

describe('rollbackRelease', () => {
  it('makes an earlier release live again without rebuilding', async () => {
    const registry = createMemoryReleaseRegistry();
    const first = await publishSite(input(createMemoryReleaseStore(), registry));
    const second = await publishSite(input(createMemoryReleaseStore(), registry));
    expect(second.previousLiveId).toBe(first.release.id);
    const restored = await rollbackRelease({
      blogId: 'blog-a',
      releaseId: first.release.id,
      registry,
      expectedLiveId: second.release.id,
    });
    expect(restored.id).toBe(first.release.id);
    expect(await registry.live('blog-a')).toBe(first.release.id);
  });

  it("refuses another blog's release, unknown releases and a stale live release", async () => {
    const registry = createMemoryReleaseRegistry();
    const first = await publishSite(input(createMemoryReleaseStore(), registry));
    const second = await publishSite(input(createMemoryReleaseStore(), registry));
    for (const [blogId, releaseId] of [
      ['blog-b', first.release.id],
      ['blog-a', 'release-missing'],
    ] as const)
      expect((await failure(rollbackRelease({ blogId, releaseId, registry }))).failure).toBe(
        'not-found',
      );
    const stale = await failure(
      rollbackRelease({
        blogId: 'blog-a',
        releaseId: first.release.id,
        registry,
        expectedLiveId: first.release.id,
      }),
    );
    expect(stale.failure).toBe('conflict');
    expect(await registry.live('blog-a')).toBe(second.release.id);
  });
});

describe('createDirectoryReleaseHost', () => {
  it('serves the live release through an atomically swapped symlink', async () => {
    const root = await mkdtemp(join(scratch, 'host-'));
    const host = createDirectoryReleaseHost(root);
    const first = await publishSite(input(host.store, host.registry));
    const current = host.currentPath('blog-a');
    expect((await lstat(current)).isSymbolicLink()).toBe(true);
    expect(await readlink(current)).toBe(`releases/${first.release.id}`);
    expect(await readFile(join(current, 'index.html'), 'utf8')).toContain('<!DOCTYPE html>');

    // A different snapshot has a different id; renderers cache pages by it.
    const changed: ContentSnapshot = {
      ...content,
      id: 'f'.repeat(64),
      site: { ...content.site, title: 'Renamed blog' },
    };
    const second = await publishSite(
      input(host.store, host.registry, { content: changed, contentSnapshotId: 'snapshot-2' }),
    );
    expect(await readFile(join(current, 'index.html'), 'utf8')).toContain('Renamed blog');
    await rollbackRelease({
      blogId: 'blog-a',
      releaseId: first.release.id,
      registry: host.registry,
    });
    expect(await readFile(join(current, 'index.html'), 'utf8')).not.toContain('Renamed blog');
    expect(await host.registry.get('blog-a', second.release.id)).toMatchObject({
      contentSnapshotId: 'snapshot-2',
    });
    // No temporary links are left behind.
    expect((await readdir(join(root, 'blog-a'))).sort()).toEqual([
      'current',
      'records',
      'releases',
    ]);
  });

  it('refuses to discard the live release, to record twice, and paths outside a release', async () => {
    const root = await mkdtemp(join(scratch, 'host-'));
    const host = createDirectoryReleaseHost(root);
    const published = await publishSite(input(host.store, host.registry));
    await expect(host.store.discard('blog-a', published.release.id)).rejects.toThrow(/live/u);
    await expect(host.registry.record(published.release)).rejects.toThrow();
    const file = { path: '../escape.txt', bytes: 1, sha256: '', contentType: 'text/plain' };
    await expect(host.store.put('blog-a', 'release-x', file, Buffer.from('x'))).rejects.toThrow(
      /Invalid release path/u,
    );
    await expect(
      host.store.put('../blog', 'release-x', { ...file, path: 'a.txt' }, Buffer.from('x')),
    ).rejects.toThrow(/Invalid blog id/u);
  });
});

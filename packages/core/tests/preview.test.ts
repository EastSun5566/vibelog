import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { createMemoryDesignStore } from '../src/design/revisions.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import { diffWorkspaces } from '../src/preview/diff.js';
import { MAX_STYLE_DRAFT_LENGTH } from '../src/preview/runtime.js';
import { createPreviewSearchCache } from '../src/preview/search.js';
import {
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewService,
  PreviewError,
  type PreviewResponse,
  type PreviewService,
} from '../src/preview/session.js';
import { closeSearch } from '../src/publisher/search.js';
import { createRenderer, type Renderer } from '../src/renderer/renderer.js';
import { SITE, fixtureSnapshot } from './helpers.js';

const STUDIO = 'https://studio.example.com';
const THEME = 'styles/theme.css';

let content: ContentSnapshot;
let design: DesignWorkspace;
let renderer: Renderer;
let scratch: string;
let clock = new Date('2026-12-07T00:00:00Z');

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  renderer = createRenderer({ isolation: 'inline' });
  scratch = await mkdtemp(join(tmpdir(), 'vibelog-engine-preview-'));
});

afterAll(async () => {
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
});

function setup(overrides: { recentStates?: number } = {}) {
  const designs = createMemoryDesignStore();
  const drafts = createMemoryDraftPointer();
  const service = createPreviewService({
    designs,
    drafts,
    sessions: createMemoryPreviewSessionStore(),
    content: {
      current: () => Promise.resolve(content),
      get: (_blogId, id) => Promise.resolve(id === content.id ? content : null),
    },
    renderer,
    siteUrl: () => SITE,
    defaultDesign: () => Promise.resolve(design),
    studioOrigin: STUDIO,
    search: createPreviewSearchCache({ directory: join(scratch, 'search') }),
    now: () => clock,
    ...overrides,
  });
  return { service, designs, drafts };
}

const css = (files: Readonly<Record<string, string>>) => files[THEME] ?? '';
const write = (sequence: number, text: string) => ({
  expectedSequence: sequence,
  changes: [{ type: 'write' as const, path: THEME, content: text }],
});

async function failure(promise: Promise<unknown>): Promise<PreviewError> {
  try {
    await promise;
  } catch (cause) {
    if (cause instanceof PreviewError) return cause;
    throw cause;
  }
  throw new Error('Expected a PreviewError');
}

async function page(
  service: PreviewService,
  token: string,
  sequence: number,
  path: string,
): Promise<PreviewResponse> {
  return service.resolve({ token, sequence, path, basePath: `/s/${token}/${String(sequence)}` });
}

describe('preview sessions', () => {
  it('opens on the blog’s draft, creating it from the default design the first time', async () => {
    const { service, drafts } = setup();
    const { token, session } = await service.open({ userId: 'u1', blogId: 'b1' });
    expect(session).toMatchObject({
      sequence: 0,
      currentRoute: '/',
      unsaved: false,
      canUndo: false,
      canRedo: false,
      contentSnapshotId: content.id,
    });
    expect(await drafts.get('b1')).toBe(session.baseDesignRevisionId);
    expect(session.files).toEqual(design.files);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const again = await service.open({ userId: 'u1', blogId: 'b1' });
    expect(again.session.baseDesignRevisionId).toBe(session.baseDesignRevisionId);
    expect(again.token).not.toBe(token);
  });

  it('renders only the requested route, with links and assets under the preview path', async () => {
    const { service } = setup();
    const { token } = await service.open({ userId: 'u1', blogId: 'b1' });
    const post = content.posts[0];
    if (!post) throw new Error('fixture has no posts');
    const before = renderer.stats().pageMisses;
    const response = await page(service, token, 0, post.path);
    expect(renderer.stats().pageMisses - before).toBe(1);
    if (response.kind !== 'page') throw new Error(response.kind);
    expect(response.status).toBe(200);
    expect(response.html).toContain(`href="/s/${token}/0/blog/"`);
    expect(response.html).toContain(`<script type="module" src="/s/${token}/0/__vibe/preview.js">`);
    expect(response.html).toContain('<meta name="robots" content="noindex, nofollow">');
    const missing = await page(service, token, 0, '/no/such/page/');
    expect(missing).toMatchObject({ kind: 'page', status: 404 });
  });

  it('serves the platform assets, the design CSS of that sequence and the runtime', async () => {
    const { service, designs } = setup();
    const { token, session } = await service.open({ userId: 'u1', blogId: 'b1' });
    const compiled = await renderer.compile(
      (await designs.getWorkspace(
        (await designs.getRevision(session.baseDesignRevisionId))?.workspaceHash ?? '',
      )) ?? design,
    );
    const cssPath = compiled.design?.cssPath ?? '';
    expect(await page(service, token, 0, cssPath)).toMatchObject({
      kind: 'asset',
      contentType: 'text/css; charset=utf-8',
      immutable: true,
    });
    expect(await page(service, token, 0, '/assets/theme.000000000000.css')).toEqual({
      kind: 'not-found',
    });
    expect(await page(service, token, 0, '/assets/vibe.css')).toMatchObject({ kind: 'asset' });
    const runtime = await page(service, token, 0, '/__vibe/preview.js');
    if (runtime.kind !== 'asset') throw new Error(runtime.kind);
    expect(String(runtime.body)).toContain(`const studio = "${STUDIO}";`);
  });

  it('serves a search index built from the session’s content snapshot', async () => {
    const { service } = setup();
    const { token } = await service.open({ userId: 'u1', blogId: 'b1' });
    const ui = await page(service, token, 0, '/pagefind/pagefind-component-ui.js');
    expect(ui).toMatchObject({ kind: 'asset', contentType: 'text/javascript; charset=utf-8' });
    expect(await page(service, token, 0, '/pagefind/../secret')).toEqual({ kind: 'not-found' });
  }, 30_000);

  it('refuses unknown tokens, expired sessions and other users', async () => {
    const { service } = setup();
    const { token, session } = await service.open({ userId: 'u1', blogId: 'b1' });
    expect(await page(service, 'nope', 0, '/')).toEqual({ kind: 'not-found' });
    expect((await failure(service.get(session.id, 'u2'))).code).toBe('not-found');
    const saved = clock;
    clock = new Date(clock.getTime() + 3 * 60 * 60 * 1000);
    try {
      expect(await page(service, token, 0, '/')).toEqual({ kind: 'not-found' });
      expect((await failure(service.get(session.id, 'u1'))).code).toBe('not-found');
    } finally {
      clock = saved;
    }
  });

  it('applies valid edits as new sequences and keeps the last good state on errors', async () => {
    const { service } = setup();
    const { token, session } = await service.open({ userId: 'u1', blogId: 'b1' });
    const original = css(session.files);
    const first = await service.apply(
      session.id,
      'u1',
      write(0, `${original}\nbody { color: rgb(200 0 0) }\n`),
    );
    expect(first.result.ok).toBe(true);
    expect(first.session).toMatchObject({ sequence: 1, unsaved: true, canUndo: false });

    const invalid = await service.apply(
      session.id,
      'u1',
      write(1, `${original}\nbody { background: url(https://evil.example/x.png) }\n`),
    );
    expect(invalid.result.ok).toBe(false);
    expect(invalid.result.diagnostics[0]).toMatchObject({
      path: THEME,
      line: expect.any(Number) as unknown,
    });
    expect(invalid.session.sequence).toBe(1);
    expect(css(invalid.session.files)).toContain('rgb(200 0 0)');

    const stale = await service.apply(session.id, 'u1', write(0, original));
    expect(stale.result).toMatchObject({ ok: false, conflict: true });

    // The previous sequence still renders while a page of it may be loading.
    expect(await page(service, token, 0, '/')).toMatchObject({ kind: 'page', status: 200 });
    expect(await page(service, token, 1, '/')).toMatchObject({ kind: 'page', status: 200 });
    expect(await page(service, token, 2, '/')).toEqual({ kind: 'not-found' });
  });

  it('forgets states older than the recent ones', async () => {
    const { service } = setup({ recentStates: 2 });
    const { token, session } = await service.open({ userId: 'u1', blogId: 'b1' });
    for (let sequence = 0; sequence < 4; sequence++)
      await service.apply(
        session.id,
        'u1',
        write(sequence, `${css(session.files)}\n.x${String(sequence)} { color: red }\n`),
      );
    expect(await page(service, token, 0, '/')).toEqual({ kind: 'gone', sequence: 4 });
    expect(await page(service, token, 2, '/')).toMatchObject({ kind: 'page' });
  });

  it('serializes concurrent edits of one session', async () => {
    const { service } = setup();
    const { session } = await service.open({ userId: 'u1', blogId: 'b1' });
    const results = await Promise.all(
      ['red', 'blue'].map((color) =>
        service.apply(
          session.id,
          'u1',
          write(0, `${css(session.files)}\nbody { color: ${color} }\n`),
        ),
      ),
    );
    expect(results.map((item) => item.result.ok).sort()).toEqual([false, true]);
    expect((await service.get(session.id, 'u1')).sequence).toBe(1);
  });

  it('tracks the route the writer is looking at', async () => {
    const { service } = setup();
    const { session } = await service.open({ userId: 'u1', blogId: 'b1' });
    expect((await service.navigate(session.id, 'u1', '/tags')).currentRoute).toBe('/tags/');
    expect((await failure(service.navigate(session.id, 'u1', '/nope/'))).code).toBe(
      'invalid-route',
    );
  });
});

describe('style drafts', () => {
  it('checks draft CSS for the session owner only, and stores nothing', async () => {
    const { service } = setup();
    const { session } = await service.open({ userId: 'u1', blogId: 'b1' });
    const checked = await service.checkStyleDraft(session.id, 'u1', ':root { --accent: #c2410c; }');
    expect(checked.css).toContain('--accent:#c2410c');
    expect(await service.checkStyleDraft(session.id, 'u1', '  ')).toEqual({ css: '' });
    expect(
      await service.checkStyleDraft(session.id, 'u1', 'a { background: url(https://x.test/); }'),
    ).toEqual({ css: null });
    const longest = `/*${'x'.repeat(MAX_STYLE_DRAFT_LENGTH - 4)}*/`;
    expect((await service.checkStyleDraft(session.id, 'u1', longest)).css).not.toBeNull();
    expect(await service.checkStyleDraft(session.id, 'u1', `${longest} `)).toEqual({ css: null });
    expect((await failure(service.checkStyleDraft(session.id, 'u2', 'a{}'))).code).toBe(
      'not-found',
    );
    expect((await service.get(session.id, 'u1')).sequence).toBe(0);
  });

  it('serves a runtime that adopts draft styles only from the Studio', async () => {
    const { service } = setup();
    const { token } = await service.open({ userId: 'u1', blogId: 'b1' });
    const runtime = await page(service, token, 0, '/__vibe/preview.js');
    if (runtime.kind !== 'asset') throw new Error(runtime.kind);
    const source = String(runtime.body);
    expect(source).toContain("data.type === 'vibe:style-draft'");
    expect(source).toContain('replaceSync');
    expect(source.indexOf('event.origin !== studio')).toBeLessThan(
      source.indexOf("data.type === 'vibe:style-draft'"),
    );
  });
});

describe('design history', () => {
  async function edited(service: PreviewService, id: string, sequence: number, rule: string) {
    const current = await service.get(id, 'u1');
    const { result } = await service.apply(
      id,
      'u1',
      write(sequence, `${css(current.files)}\n${rule}\n`),
    );
    if (!result.ok) throw new Error(result.diagnostics[0]?.message);
  }

  it('saves edits as revisions and moves the draft', async () => {
    const { service, drafts } = setup();
    const { session } = await service.open({ userId: 'u1', blogId: 'b1' });
    await edited(service, session.id, 0, '.one { color: red }');
    const { revision, session: saved } = await service.save(session.id, 'u1', {
      expectedSequence: 1,
    });
    expect(revision).toMatchObject({ parentId: session.baseDesignRevisionId, source: 'manual' });
    expect(saved).toMatchObject({
      baseDesignRevisionId: revision.id,
      unsaved: false,
      canUndo: true,
    });
    expect(await drafts.get('b1')).toBe(revision.id);
    // Saving without changes adds nothing.
    expect((await service.save(session.id, 'u1', { expectedSequence: 1 })).revision.id).toBe(
      revision.id,
    );
    expect((await failure(service.save(session.id, 'u1', { expectedSequence: 0 }))).code).toBe(
      'conflict',
    );
  });

  it('undoes and redoes committed revisions, refusing to drop unsaved edits', async () => {
    const { service, drafts } = setup();
    const { session } = await service.open({ userId: 'u1', blogId: 'b1' });
    const first = session.baseDesignRevisionId;
    await edited(service, session.id, 0, '.one { color: red }');
    const { revision: second } = await service.save(session.id, 'u1', { expectedSequence: 1 });
    await edited(service, session.id, 1, '.two { color: blue }');
    expect((await failure(service.undo(session.id, 'u1'))).code).toBe('unsaved-changes');

    const undone = await service.undo(session.id, 'u1', { discard: true });
    expect(undone).toMatchObject({
      baseDesignRevisionId: first,
      sequence: 3,
      unsaved: false,
      canRedo: true,
    });
    expect(css(undone.files)).not.toContain('.one');
    expect(await drafts.get('b1')).toBe(first);
    expect((await failure(service.undo(session.id, 'u1'))).code).toBe('nothing-to-undo');

    const redone = await service.redo(session.id, 'u1');
    expect(redone).toMatchObject({ baseDesignRevisionId: second.id, canRedo: false });
    expect(css(redone.files)).toContain('.one');
    expect((await failure(service.redo(session.id, 'u1'))).code).toBe('nothing-to-redo');
  });

  it('restores an earlier design as a new revision and shows what each revision changed', async () => {
    const { service } = setup();
    const { session } = await service.open({ userId: 'u1', blogId: 'b1' });
    const first = session.baseDesignRevisionId;
    await edited(service, session.id, 0, '.one { color: red }');
    const { revision: second } = await service.save(session.id, 'u1', { expectedSequence: 1 });
    const { revision: restored, session: after } = await service.restore(session.id, 'u1', first);
    expect(restored).toMatchObject({ parentId: second.id });
    expect(after.files).toEqual(design.files);
    expect((await service.history(session.id, 'u1')).map((item) => item.id)).toEqual([
      restored.id,
      second.id,
      first,
    ]);
    const changes = await service.diff(session.id, 'u1', second.id);
    expect(changes).toEqual([
      {
        path: THEME,
        status: 'changed',
        lines: expect.arrayContaining([{ kind: 'added', text: '.one { color: red }' }]) as unknown,
      },
    ]);
    expect((await failure(service.restore(session.id, 'u1', 'other'))).code).toBe('not-found');

    // The files a summary is read from: what changed, with the manifest and stylesheets (ADR-041).
    const files = await service.revisionFiles(session.id, 'u1', second.id);
    expect(files.first).toBe(false);
    expect(Object.keys(files.before).sort()).toEqual(['manifest.json', THEME]);
    expect(files.before[THEME]).toBe(css(design.files));
    expect(files.after[THEME]).toContain('.one');
    const start = await service.revisionFiles(session.id, 'u1', first);
    expect(start).toEqual({ first: true, before: {}, after: design.files });
    expect((await failure(service.revisionFiles(session.id, 'u1', 'other'))).code).toBe(
      'not-found',
    );
    expect((await failure(service.revisionFiles(session.id, 'u2', second.id))).code).toBe(
      'not-found',
    );
  });

  it('names the posts to check against the design to its owner only (ADR-042)', async () => {
    const { service } = setup();
    const { session } = await service.open({ userId: 'u1', blogId: 'b1' });
    const posts = await service.postsToCheck(session.id, 'u1');
    expect(posts[0]).toEqual({ path: '/blog/code-and-math/', title: expect.any(String) as string });
    expect((await failure(service.postsToCheck(session.id, 'u2'))).code).toBe('not-found');
  });

  it('stops a session whose draft another session moved', async () => {
    const { service } = setup();
    const a = (await service.open({ userId: 'u1', blogId: 'b1' })).session;
    const b = (await service.open({ userId: 'u1', blogId: 'b1' })).session;
    await edited(service, a.id, 0, '.a { color: red }');
    await service.save(a.id, 'u1', { expectedSequence: 1 });
    await edited(service, b.id, 0, '.b { color: blue }');
    expect((await failure(service.save(b.id, 'u1', { expectedSequence: 1 }))).code).toBe(
      'draft-changed',
    );
  });
});

describe('diffWorkspaces', () => {
  it('reports added, removed and changed files with context', () => {
    const lines = (count: number, change?: number) =>
      Array.from({ length: count }, (_, index) =>
        index === change ? 'changed' : `line ${String(index)}`,
      ).join('\n');
    const diff = diffWorkspaces(
      { files: { 'a.css': lines(20), 'b.css': 'x' } },
      { files: { 'a.css': lines(20, 10), 'c.css': 'y\nz' } },
    );
    expect(diff.map((item) => [item.path, item.status])).toEqual([
      ['a.css', 'changed'],
      ['b.css', 'removed'],
      ['c.css', 'added'],
    ]);
    expect(diff[0]?.lines).toEqual([
      { kind: 'context', text: 'line 7' },
      { kind: 'context', text: 'line 8' },
      { kind: 'context', text: 'line 9' },
      { kind: 'removed', text: 'line 10' },
      { kind: 'added', text: 'changed' },
      { kind: 'context', text: 'line 11' },
      { kind: 'context', text: 'line 12' },
      { kind: 'context', text: 'line 13' },
    ]);
  });
});

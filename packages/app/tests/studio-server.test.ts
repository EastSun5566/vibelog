import { join } from 'node:path';
import {
  createContentSnapshot,
  createMemoryDesignStore,
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewService,
  createRenderer,
  loadBundledDesign,
  MAX_STYLE_DRAFT_LENGTH,
  readSourceArtifact,
  type PostToCheck,
  type PreviewSessionView,
  type PreviewService,
} from '@vibelog/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFrameMessage, routeOf } from '../src/studio-client/protocol.js';
import { createPreviewApp, createStudioApp, type StudioUser } from '../src/studio/index.js';

const STUDIO = 'https://studio.example.com';
const PREVIEW = 'https://preview.example.net';
const renderer = createRenderer();
afterAll(() => renderer.close());

let service: PreviewService;
let preview: ReturnType<typeof createPreviewApp>;
let studio: ReturnType<typeof createStudioApp>;
let user: StudioUser | null = { userId: 'writer', blogIds: ['blog'] };

beforeAll(async () => {
  const raw = await readSourceArtifact(
    join(import.meta.dirname, '..', '..', 'core', 'fixtures', 'source'),
  );
  const content = await createContentSnapshot(raw, { createdAt: '2026-01-01T00:00:00.000Z' });
  service = createPreviewService({
    designs: createMemoryDesignStore(),
    drafts: createMemoryDraftPointer(),
    sessions: createMemoryPreviewSessionStore(),
    content: {
      current: () => Promise.resolve(content),
      get: () => Promise.resolve(content),
    },
    renderer,
    siteUrl: () => 'https://writer.example.com',
    defaultDesign: () => loadBundledDesign(),
    studioOrigin: STUDIO,
  });
  preview = createPreviewApp({ service, studioOrigin: STUDIO });
  studio = createStudioApp({
    service,
    studioOrigin: STUDIO,
    previewOrigin: PREVIEW,
    authenticate: () => Promise.resolve(user),
    clientDir: join(import.meta.dirname, 'missing-client'),
  });
}, 60_000);

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  studio.request(`${STUDIO}${path}`, {
    method,
    headers: {
      Origin: STUDIO,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function open(): Promise<{ session: PreviewSessionView; token: string }> {
  const response = await call('POST', '/api/sessions', { blogId: 'blog' });
  expect(response.status).toBe(201);
  const { session, previewBase } = (await response.json()) as {
    session: PreviewSessionView;
    previewBase: string;
  };
  expect(previewBase.startsWith(`${PREVIEW}/s/`)).toBe(true);
  return { session, token: previewBase.slice(`${PREVIEW}/s/`.length) };
}

describe('preview origin', () => {
  it('serves a page with the isolation headers', async () => {
    const { session, token } = await open();
    const response = await preview.request(`${PREVIEW}/s/${token}/${String(session.sequence)}/`);
    expect(response.status).toBe(200);
    const policy = response.headers.get('Content-Security-Policy') ?? '';
    expect(policy).toContain(`frame-ancestors ${STUDIO}`);
    expect(policy).toContain('sandbox allow-scripts');
    expect(policy).not.toContain('allow-same-origin');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain(`/s/${token}/${String(session.sequence)}/__vibe/preview.js`);
    expect(html).toContain('noindex');
  });

  it('serves the runtime and the theme CSS', async () => {
    const { session, token } = await open();
    const base = `${PREVIEW}/s/${token}/${String(session.sequence)}`;
    const runtime = await preview.request(`${base}/__vibe/preview.js`);
    expect(runtime.headers.get('Content-Type')).toContain('javascript');
    expect(await runtime.text()).toContain(JSON.stringify(STUDIO));
    const page = await (await preview.request(`${base}/`)).text();
    const css = /href="[^"]*?(\/assets\/theme\.[^"]+\.css)"/u.exec(page)?.[1];
    expect(css).toBeDefined();
    const sheet = await preview.request(`${base}${css ?? ''}`);
    expect(sheet.status).toBe(200);
    expect(sheet.headers.get('Cache-Control')).toContain('immutable');
  });

  it('answers unknown tokens, bad sequences and other paths with 404', async () => {
    const { session, token } = await open();
    const unknown = 'A'.repeat(43);
    expect((await preview.request(`${PREVIEW}/s/${unknown}/0/`)).status).toBe(404);
    expect((await preview.request(`${PREVIEW}/s/short/0/`)).status).toBe(404);
    expect((await preview.request(`${PREVIEW}/s/${token}/x/`)).status).toBe(404);
    expect((await preview.request(`${PREVIEW}/`)).status).toBe(404);
    const missing = await preview.request(
      `${PREVIEW}/s/${token}/${String(session.sequence)}/no/such/page/`,
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Content-Security-Policy')).toContain('sandbox');
  });

  it('redirects to the trailing slash and refuses writes', async () => {
    const { token } = await open();
    const redirect = await preview.request(`${PREVIEW}/s/${token}/0`);
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('Location')).toBe(`/s/${token}/0/`);
    const post = await preview.request(`${PREVIEW}/s/${token}/0/`, { method: 'POST' });
    expect(post.status).toBe(405);
  });

  it('answers 410 for a sequence that is no longer kept', async () => {
    const { session, token } = await open();
    let current = session;
    for (let index = 0; index < 6; index += 1) {
      const response = await call('POST', `/api/sessions/${session.id}/changes`, {
        expectedSequence: current.sequence,
        changes: [
          {
            type: 'write',
            path: 'styles/theme.css',
            content: `${session.files['styles/theme.css'] ?? ''}\n/* ${String(index)} */`,
          },
        ],
      });
      current = ((await response.json()) as { session: PreviewSessionView }).session;
    }
    expect(
      (await preview.request(`${PREVIEW}/s/${token}/${String(session.sequence)}/`)).status,
    ).toBe(410);
  });
});

describe('studio API', () => {
  it('requires a signed-in user', async () => {
    user = null;
    try {
      expect((await call('GET', '/')).status).toBe(401);
      expect((await call('POST', '/api/sessions', { blogId: 'blog' })).status).toBe(401);
    } finally {
      user = { userId: 'writer', blogIds: ['blog'] };
    }
  });

  it('refuses writes from other origins and bodies that are not JSON', async () => {
    const foreign = await call('POST', '/api/sessions', { blogId: 'blog' }, { Origin: PREVIEW });
    expect(foreign.status).toBe(403);
    const opaque = await call('POST', '/api/sessions', { blogId: 'blog' }, { Origin: 'null' });
    expect(opaque.status).toBe(403);
    const form = await studio.request(`${STUDIO}/api/sessions`, {
      method: 'POST',
      headers: { Origin: STUDIO, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'blogId=blog',
    });
    expect(form.status).toBe(415);
  });

  it('serves the shell with a strict policy that only frames the preview origin', async () => {
    const response = await call('GET', '/');
    expect(response.status).toBe(200);
    const policy = response.headers.get('Content-Security-Policy') ?? '';
    expect(policy).toContain(`frame-src ${PREVIEW}`);
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("script-src 'self'");
    expect(await response.text()).toContain(`data-preview-origin="${PREVIEW}"`);
    expect((await call('GET', '/?blog=other')).status).toBe(404);
  });

  it('opens sessions only for the user’s own blogs', async () => {
    expect((await call('POST', '/api/sessions', { blogId: 'other' })).status).toBe(404);
    expect((await call('POST', '/api/sessions', { blogId: '' })).status).toBe(400);
  });

  it('applies valid changes, reports invalid ones and conflicts', async () => {
    const { session } = await open();
    const css = session.files['styles/theme.css'] ?? '';
    const changes = (content: string, expectedSequence = session.sequence) =>
      call('POST', `/api/sessions/${session.id}/changes`, {
        expectedSequence,
        changes: [{ type: 'write', path: 'styles/theme.css', content }],
      });

    const invalid = await changes(`${css}\nbody { background: url(x.png) }`);
    expect(invalid.status).toBe(422);
    const rejected = (await invalid.json()) as {
      ok: boolean;
      diagnostics: { code: string; path: string }[];
    };
    expect(rejected.ok).toBe(false);
    expect(rejected.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'css.url-not-allowed', path: 'styles/theme.css' }),
    );

    const valid = await changes(`${css}\nbody { color: red }`);
    expect(valid.status).toBe(200);
    const accepted = (await valid.json()) as { session: PreviewSessionView };
    expect(accepted.session.sequence).toBe(session.sequence + 1);
    expect(accepted.session.unsaved).toBe(true);

    const stale = await changes(`${css}\nbody { color: blue }`);
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { conflict: boolean }).conflict).toBe(true);
  });

  it('saves, lists history, diffs and undoes', async () => {
    const { session } = await open();
    const css = session.files['styles/theme.css'] ?? '';
    const applied = (await (
      await call('POST', `/api/sessions/${session.id}/changes`, {
        expectedSequence: session.sequence,
        changes: [
          { type: 'write', path: 'styles/theme.css', content: `${css}\n.x { color: red }` },
        ],
      })
    ).json()) as { session: PreviewSessionView };

    const saved = await call('POST', `/api/sessions/${session.id}/save`, {
      expectedSequence: applied.session.sequence,
    });
    expect(saved.status).toBe(200);
    const history = (await (await call('GET', `/api/sessions/${session.id}/history`)).json()) as {
      revisions: { id: string }[];
    };
    const [newest] = history.revisions;
    const diff = (await (
      await call('GET', `/api/sessions/${session.id}/revisions/${newest?.id ?? ''}/diff`)
    ).json()) as { files: { path: string; lines: { kind: string; text: string }[] }[] };
    expect(diff.files[0]?.path).toBe('styles/theme.css');
    expect(diff.files[0]?.lines).toContainEqual({ kind: 'added', text: '.x { color: red }' });
    const files = (await (
      await call('GET', `/api/sessions/${session.id}/revisions/${newest?.id ?? ''}/files`)
    ).json()) as { first: boolean; after: Record<string, string> };
    expect(files.first).toBe(false);
    expect(files.after['styles/theme.css']).toContain('.x { color: red }');
    expect((await call('GET', `/api/sessions/${session.id}/revisions/none/files`)).status).toBe(
      404,
    );

    const undone = await call('POST', `/api/sessions/${session.id}/undo`, {});
    expect(undone.status).toBe(200);
    expect(((await undone.json()) as { session: PreviewSessionView }).session.canRedo).toBe(true);
    const nothing = await call('POST', `/api/sessions/${session.id}/redo`, { discard: false });
    expect(nothing.status).toBe(200);
  });

  it('maps service errors to status codes', async () => {
    const { session } = await open();
    expect((await call('GET', '/api/sessions/nope')).status).toBe(404);
    const route = await call('POST', `/api/sessions/${session.id}/navigate`, { path: '/no/such/' });
    expect(route.status).toBe(422);
    const ok = await call('POST', `/api/sessions/${session.id}/navigate`, { path: '/tags' });
    expect(((await ok.json()) as { session: PreviewSessionView }).session.currentRoute).toBe(
      '/tags/',
    );
    expect((await call('POST', `/api/sessions/${session.id}/redo`, {})).status).toBe(409);
    expect((await call('DELETE', `/api/sessions/${session.id}`)).status).toBe(204);
    expect((await call('GET', `/api/sessions/${session.id}`)).status).toBe(404);
  });

  it('checks style drafts with the CSS policy, for the session owner only', async () => {
    const { session } = await open();
    const path = `/api/sessions/${session.id}/style-draft`;
    const draft = async (css: unknown) => {
      const response = await call('POST', path, { css });
      return { status: response.status, body: (await response.json()) as { css: string | null } };
    };
    const valid = await draft(':root { --background: #f6f1e7; }');
    expect(valid.status).toBe(200);
    expect(valid.body.css).toContain('--background:#f6f1e7');
    expect((await draft('body { background: url(https://x.test/a.png); }')).body).toEqual({
      css: null,
    });
    expect((await draft('x'.repeat(MAX_STYLE_DRAFT_LENGTH + 1))).status).toBe(400);
    expect((await draft(42)).status).toBe(400);
    const owner = user;
    user = { userId: 'someone-else', blogIds: ['blog'] };
    try {
      expect((await draft('a{}')).status).toBe(404);
    } finally {
      user = owner;
    }
    expect((await call('GET', `/api/sessions/${session.id}`)).status).toBe(200);
  });

  it('names the posts to check against the design, for the session owner only', async () => {
    const { session } = await open();
    const path = `/api/sessions/${session.id}/posts-to-check`;
    const { posts } = (await (await call('GET', path)).json()) as { posts: PostToCheck[] };
    expect(posts.length).toBeGreaterThan(0);
    for (const post of posts) expect(Object.keys(post).sort()).toEqual(['path', 'title']);
    const owner = user;
    user = { userId: 'someone-else', blogIds: ['blog'] };
    try {
      expect((await call('GET', path)).status).toBe(404);
    } finally {
      user = owner;
    }
  });

  it('answers 503 while the client is not built', async () => {
    expect((await studio.request(`${STUDIO}/assets/studio.js`)).status).toBe(503);
    expect((await studio.request(`${STUDIO}/assets/other.js`)).status).toBe(404);
  });
});

describe('frame messages', () => {
  const frame = {};
  const page = { type: 'vibe:page', path: '/blog/', title: 'Blog', sequence: 2 };

  it('accepts well-formed messages from the frame only', () => {
    expect(readFrameMessage({ source: frame, origin: 'null', data: page }, frame)).toEqual(page);
    expect(readFrameMessage({ source: {}, origin: 'null', data: page }, frame)).toBeNull();
    expect(readFrameMessage({ source: frame, origin: STUDIO, data: page }, frame)).toBeNull();
    expect(readFrameMessage({ source: frame, origin: 'null', data: page }, null)).toBeNull();
    expect(
      readFrameMessage(
        { source: frame, origin: 'null', data: { type: 'vibe:scroll', y: 40 } },
        frame,
      ),
    ).toEqual({ type: 'vibe:scroll', y: 40 });
  });

  it('drops malformed fields and unknown types', () => {
    const bad = [
      { ...page, path: 'https://evil.example/' },
      { ...page, path: '//evil.example/' },
      { ...page, sequence: 1.5 },
      { ...page, title: 'x'.repeat(501) },
      { ...page, extra: '<script>' } as unknown,
      { type: 'vibe:scroll', y: -1 },
      { type: 'vibe:scroll', y: Number.NaN },
      { type: 'vibe:navigate', path: '/' },
      'vibe:page',
      null,
    ];
    const results = bad.map((data) =>
      readFrameMessage({ source: frame, origin: 'null', data }, frame),
    );
    // Extra fields are dropped rather than refused.
    expect(results[4]).toEqual(page);
    expect(results.filter((_, index) => index !== 4)).toEqual(Array(bad.length - 1).fill(null));
  });

  it('takes the route part of a path', () => {
    expect(routeOf('/blog/?q=1#top')).toBe('/blog/');
    expect(routeOf('/')).toBe('/');
  });
});

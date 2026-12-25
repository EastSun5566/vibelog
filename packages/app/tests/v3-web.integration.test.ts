import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, like } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ContentSourceName } from '@vibelog/core';
import { CONTENT_SECURITY_POLICY } from '@vibelog/core';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { loadAppConfig } from '../src/config.js';
import type { AppSession } from '../src/auth.js';
import { AppDatabase, type OperationRecord } from '../src/database.js';
import { createApp } from '../src/index.js';
import { AppOperationExecutor } from '../src/jobs.js';
import type { TransactionalEmailSender } from '../src/ports/transactional-email.js';
import { rateLimit, user, verification } from '../src/schema.js';
import { closeHttpServer, startHttpServer } from '../src/server-runtime.js';
import { createV3Runtime, type V3Runtime } from '../src/v3/runtime.js';
import { onboardingPage, operationPage } from '../src/views.js';

const url = process.env.TEST_DATABASE_URL;
const THEME = 'styles/theme.css';

/** The web app on V3: dashboard, Studio, preview origin, publish and the public host. */
describe.skipIf(!url)('V3 in the web app', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const config = loadAppConfig({
    APP_ORIGIN: 'http://vibelog.localhost:3000',
    DATABASE_URL: url ?? 'postgresql://unused',
    BETTER_AUTH_SECRET: 'v3-web-test-secret-at-least-thirty-two-characters',
    OBJECT_STORE: 'filesystem',
    OBJECT_STORE_DIRECTORY: '/unused',
    EMAIL_PROVIDER: 'mailpit',
    MAILPIT_API_URL: 'http://localhost:8025',
    EMAIL_FROM: 'login@example.com',
  });
  const address = `${randomUUID()}@example.com`;
  const send = vi.fn<TransactionalEmailSender['sendMagicLink']>(() => Promise.resolve());
  const appHost = { Host: 'vibelog.localhost:3000', Origin: config.appOrigin };
  let directory: string;
  let v3: V3Runtime;
  let executor: AppOperationExecutor;
  let app: ReturnType<typeof createApp>['app'];
  let cookie: string;
  let csrfToken: string;
  let blogId: string;
  let userId: string;
  let username: string;
  const queued: string[] = [];

  /** Runs what the web process queued, as the worker would. */
  const drain = async () => {
    while (queued.length) {
      const id = queued.shift();
      if (id) await executor.execute(id);
    }
  };
  const page = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: { ...appHost, Cookie: cookie, ...(init.headers as Record<string, string>) },
    });
  const studioJson = (path: string, body: unknown) =>
    page(`/studio/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const form = (path: string, fields: Record<string, string>) =>
    page(path, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ csrfToken, ...fields }),
    });
  const live = async (path: string) =>
    app.request(path, { headers: { Host: `${username}.vibelog.localhost:3000` } });

  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    directory = await mkdtemp(join(tmpdir(), 'vibelog-v3-web-'));
    const artifacts = new FilesystemArtifactStore(join(directory, 'objects'));
    v3 = createV3Runtime({
      database,
      artifacts,
      config,
      studioOrigin: config.appOrigin,
      scheduleGenerations: false,
      rendererIsolation: 'inline',
    });
    executor = new AppOperationExecutor(database, artifacts, config, v3, {
      contentSource: () => ({
        name: ContentSourceName.HACKMD,
        getAuthor: () => Promise.resolve({ name: 'Alice', bio: '' }),
        getPosts: () =>
          Promise.resolve({
            posts: [
              {
                id: 'one',
                title: 'First steep',
                slug: 'first-steep',
                date: '2026-01-02T00:00:00.000Z',
                content: '# First steep\n\nGreen tea at 80 °C.',
                tags: ['tea'],
              },
            ],
          }),
      }),
    });
    app = createApp({
      config,
      database,
      artifactStore: artifacts,
      emailSender: { sendMagicLink: send },
      dispatcher: {
        dispatch: async () => {
          // Only this blog's work: other test files share the database.
          const operation = blogId ? await database.getActiveOperation(blogId, userId) : null;
          if (operation?.status === 'queued') queued.push(operation.id);
          return queued.length;
        },
      },
      v3,
    }).app;

    // Sign in with a magic link, then claim and sync a blog.
    await app.request('/api/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { ...appHost, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: address, callbackURL: '/dashboard' }),
    });
    const link = send.mock.calls[0]?.[0].url;
    if (!link) throw new Error('No sign-in link');
    const signedIn = await app.request(link, { headers: appHost });
    cookie =
      signedIn.headers
        .getSetCookie()
        .find((value) => value.startsWith('vibelog.session_token='))
        ?.split(';')[0] ?? '';
    const session = (await (await page('/api/session')).json()) as {
      user: { id: string };
      csrfToken: string;
    };
    csrfToken = session.csrfToken;
    userId = session.user.id;
    username = `alice-${session.user.id.slice(0, 8).toLowerCase()}`;
    const created = await database.createBlog(session.user.id, username, 'alice');
    blogId = created.blog.id;
    await executor.execute(created.operation.id);
    await database.verifyBlogHackmd(session.user.id, blogId, 'alice');
  });
  afterAll(async () => {
    await v3.close();
    await database.db.delete(verification).where(like(verification.value, `%${address}%`));
    await database.db.delete(user).where(eq(user.email, address));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('answers people with pages and programs with JSON when something is not there', async () => {
    const html = { Accept: 'text/html,application/xhtml+xml' };
    const missing = await app.request('/no-such-page', { headers: { ...appHost, ...html } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('text/html');
    expect(missing.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await missing.text()).toContain('Page not found');
    for (const [path, accept] of [
      ['/no-such-page', 'application/json'],
      ['/assets/no-such-file.css', 'text/css,*/*;q=0.1'],
    ] as const) {
      const json = await app.request(path, { headers: { ...appHost, Accept: accept } });
      expect(json.status).toBe(404);
      expect(await json.json()).toHaveProperty('error.code', 'not_found');
    }

    const nobody = await app.request('/', {
      headers: { Host: 'nobody-here.vibelog.localhost:3000', ...html },
    });
    expect(nobody.status).toBe(404);
    expect(nobody.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(nobody.headers.get('content-security-policy')).toContain(`font-src ${config.appOrigin}`);
    const text = await nobody.text();
    expect(text).toContain('There is no blog here yet');
    expect(text).toContain(`href="${config.appOrigin}/dashboard"`);
  });

  it('says where the sign-in link went, without the address in the URL', async () => {
    const to = `${randomUUID()}@example.com`;
    const ask = (fields: Record<string, string>) =>
      app.request('/auth/magic-link', {
        method: 'POST',
        headers: appHost,
        body: new URLSearchParams({ email: to, ...fields }),
      });
    const sent = await ask({});
    expect(sent.headers.get('location')).toBe('/auth/login?sent=1');
    const cookies = sent.headers.getSetCookie().find((value) => value.includes('sent_to')) ?? '';
    expect(cookies).toContain('HttpOnly');
    const shown = async (path: string, value?: string) =>
      (
        await app.request(path, { headers: { ...appHost, ...(value ? { Cookie: value } : {}) } })
      ).text();
    const known = cookies.split(';')[0];
    expect(await shown('/auth/login?sent=1', known)).toMatch(
      new RegExp(`a sign-in link to.*${to}`, 'su'),
    );
    // Another browser only learns that a link was sent.
    const elsewhere = await shown('/auth/login?sent=1');
    expect(elsewhere).toContain('The sign-in link works for 10 minutes.');
    expect(elsewhere).not.toContain('Send it again');
    // Too soon: the page stays, and says so.
    const early = await ask({ again: '1' });
    expect(early.headers.get('location')).toBe('/auth/login?sent=1&again=wait');
    expect(await shown('/auth/login?sent=1&again=wait', known)).toContain('No new link was sent');
    expect(await shown('/auth/login?sent=1&again=sent', known)).toContain('another sign-in link');
  });

  it('opens the Studio from the dashboard, previews on the preview origin, publishes and restores', async () => {
    const dashboard = await page('/dashboard');
    expect(dashboard.status).toBe(200);
    const html = await dashboard.text();
    expect(html).toContain('href="/studio/"');
    // The dashboard script: in-place refreshes, operation progress and remembered sections.
    expect(html).toContain('src="/assets/client.js"');
    expect(html).toContain('Default design');
    expect(html).toMatch(/data-publish-button[^>]*>\s*Publish\s*</u);

    // The Studio page: its own policy, not the app's.
    const studio = await page('/studio/');
    expect(studio.status).toBe(200);
    expect(studio.headers.get('content-security-policy')).toContain(
      `frame-src ${config.previewOrigin}`,
    );
    const studioHtml = await studio.text();
    expect(studioHtml).toContain(`data-blog="${blogId}"`);
    expect(studioHtml).toContain('data-home="/dashboard"');
    expect((await page('/studio')).headers.get('location')).toBe('/studio/');

    // The dashboard's picture of the draft: one preview session while the draft is the same.
    expect(html).toContain('src="/dashboard/preview"');
    expect(dashboard.headers.get('content-security-policy')).toContain("frame-src 'self'");
    const picture = (await page('/dashboard/preview')).headers.get('location') ?? '';
    expect(picture.startsWith(`${config.previewOrigin}/s/`)).toBe(true);
    expect((await page('/dashboard/preview')).headers.get('location')).toBe(picture);
    const pictured = await app.request(new URL(picture).pathname, {
      headers: { Host: new URL(picture).host },
    });
    expect(await pictured.text()).toContain('First steep');
    expect(
      (await app.request('/dashboard/preview', { headers: appHost })).headers.get('location'),
    ).toContain('/auth/login');

    // A session, an edit and its preview on the preview origin.
    const opened = await studioJson('api/sessions', { blogId });
    expect(opened.status).toBe(201);
    const { session, previewBase } = (await opened.json()) as {
      session: { id: string; sequence: number; files: Record<string, string> };
      previewBase: string;
    };
    expect(previewBase.startsWith(`${config.previewOrigin}/s/`)).toBe(true);
    const changed = await studioJson(`api/sessions/${session.id}/changes`, {
      expectedSequence: session.sequence,
      changes: [
        {
          type: 'write',
          path: THEME,
          content: `${session.files[THEME] ?? ''}\n:root { --v3-web-marker: 1; }\n`,
        },
      ],
    });
    expect(changed.status).toBe(200);
    const previewUrl = new URL(`${previewBase}/${String(session.sequence + 1)}/`);
    const preview = await app.request(previewUrl.pathname, {
      headers: { Host: previewUrl.host },
    });
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-security-policy')).toContain(
      `frame-ancestors ${config.appOrigin}`,
    );
    expect(await preview.text()).toContain('First steep');
    expect(
      (
        await studioJson(`api/sessions/${session.id}/save`, {
          expectedSequence: session.sequence + 1,
        })
      ).status,
    ).toBe(200);

    // Writes from another origin are refused; so is the Studio without a session.
    const foreign = await app.request(`/studio/api/sessions/${session.id}/discard`, {
      method: 'POST',
      headers: {
        Host: appHost.Host,
        Cookie: cookie,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(foreign.status).toBe(403);
    expect(
      (await app.request('/studio/api/sessions', { method: 'POST', headers: appHost })).status,
    ).toBe(401);

    // A new design in the draft has a new picture.
    expect((await page('/dashboard/preview')).headers.get('location')).not.toBe(picture);

    // Publish from the dashboard; the public host serves it with the V3 policy.
    const first = await form('/actions/publish', { expectedLiveId: '' });
    expect(first.status).toBe(202);
    await drain();
    const firstRelease = await database.getActiveRelease(blogId);
    expect(firstRelease?.engineVersion).not.toBeNull();
    const home = await live('/');
    expect(home.status).toBe(200);
    expect(home.headers.get('content-security-policy')).toBe(
      `${CONTENT_SECURITY_POLICY}; frame-ancestors 'none'`,
    );
    expect(await home.text()).toContain('First steep');
    expect(
      (await form('/actions/publish', { expectedLiveId: firstRelease?.id ?? '' })).status,
    ).toBe(409);

    // A second design, published; then the first restored.
    const again = (await (await studioJson('api/sessions', { blogId })).json()) as {
      session: { id: string; sequence: number; files: Record<string, string> };
    };
    await studioJson(`api/sessions/${again.session.id}/changes`, {
      expectedSequence: again.session.sequence,
      changes: [
        {
          type: 'write',
          path: THEME,
          content: `${again.session.files[THEME] ?? ''}\n:root { --v3-web-second: 2; }\n`,
        },
      ],
    });
    await studioJson(`api/sessions/${again.session.id}/save`, {
      expectedSequence: again.session.sequence + 1,
    });
    expect(
      (await form('/actions/publish', { expectedLiveId: '00000000-0000-4000-8000-000000000000' }))
        .status,
    ).toBe(409);
    // A broken link on the blog shows the blog's own page; programs still get JSON.
    const broken = await app.request('/blog/gone/', {
      headers: { Host: `${username}.vibelog.localhost:3000`, Accept: 'text/html' },
    });
    expect(broken.status).toBe(404);
    expect(await broken.text()).toContain('site-footer');
    expect(await (await live('/blog/gone/')).json()).toHaveProperty('error.code', 'not_found');
    // From the Studio this time, under the same rules.
    const publication = async () =>
      (
        (await (await page(`/studio/api/blogs/${blogId}/publication`)).json()) as {
          publication: Record<string, unknown>;
        }
      ).publication;
    expect(await publication()).toEqual({
      address: `${username}.${new URL(config.appOrigin).host}`,
      url: expect.stringContaining(username) as string,
      liveId: firstRelease?.id,
      articles: 1,
      articlesChanged: false,
      upToDate: false,
      verifyUrl: null,
    });
    const refused = await studioJson(`api/blogs/${blogId}/publication`, { expectedLiveId: null });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'state_changed' });
    expect(
      (await studioJson('api/blogs/another/publication', { expectedLiveId: null })).status,
    ).toBe(404);
    const started = await studioJson(`api/blogs/${blogId}/publication`, {
      expectedLiveId: firstRelease?.id ?? null,
    });
    expect(started.status).toBe(202);
    const { operationId } = (await started.json()) as { operationId: string };
    const progress = async () =>
      (await page(`/studio/api/publications/${operationId}`)).json() as Promise<{
        status: string;
      }>;
    expect((await progress()).status).toBe('queued');
    // A second click while it runs starts nothing.
    expect(
      (
        await studioJson(`api/blogs/${blogId}/publication`, {
          expectedLiveId: firstRelease?.id ?? null,
        })
      ).status,
    ).toBe(409);
    await drain();
    expect((await progress()).status).toBe('succeeded');
    expect((await publication()).upToDate).toBe(true);
    const second = await database.getActiveRelease(blogId);
    expect(second?.id).not.toBe(firstRelease?.id);
    // A page that still shows the first release as live cannot restore over the second.
    const stale = await form(`/actions/releases/${firstRelease?.id ?? ''}/activate`, {
      expectedLiveId: firstRelease?.id ?? '',
    });
    expect(stale.status).toBe(409);
    expect((await database.getActiveRelease(blogId))?.id).toBe(second?.id);
    const restore = await page(`/actions/releases/${firstRelease?.id ?? ''}/activate`, {
      method: 'POST',
      body: new URLSearchParams({ csrfToken, expectedLiveId: second?.id ?? '' }),
    });
    expect(restore.status).toBe(303);
    expect((await database.getActiveRelease(blogId))?.id).toBe(firstRelease?.id);
    const restored = await (await page('/dashboard')).text();
    expect(restored).toContain('Unpublished changes');
  });

  it('waits for a new blog in plain words, and keeps account deletion off the first page', async () => {
    const operation = {
      id: '00000000-0000-4000-8000-000000000001',
      type: 'sync',
      status: 'running',
      payload: {},
      result: { progress: { kind: 'determinate', value: 1, max: 3 }, progressMessage: 'x' },
    } as unknown as OperationRecord;
    const session = { user: { email: 'a@example.com' }, csrfToken: 't' } as AppSession;
    const htmlOf = async (view: unknown) => String(await view);
    const waiting = (item: OperationRecord, building = true) =>
      htmlOf(
        operationPage(session, item, {
          building,
          backUrl: '/onboarding',
          successUrl: '/dashboard',
        }),
      );
    const running = await waiting(operation);
    expect(running).toContain('Getting your blog ready');
    expect([...running.matchAll(/<li data-state="(\w+)">/gu)].map((match) => match[1])).toEqual([
      'done',
      'current',
      'todo',
    ]);
    expect(running).toContain(`data-poll-url="/api/operations/${operation.id}"`);
    expect(running).not.toContain('editor');
    expect(await waiting({ ...operation, status: 'succeeded' })).toContain('See your blog');
    expect(await waiting(operation, false)).toContain('Sync content');

    const origin = new URL(config.appOrigin);
    expect(await htmlOf(onboardingPage(session, null, origin))).not.toContain('Delete');
    const account = await (await page('/account/agents')).text();
    expect(account).toContain('action="/actions/account/delete"');
    expect(account).not.toContain('action="/actions/blog/delete"');
  });

  it('forwards Studio requests with their bodies through the Node server', async () => {
    // app.request() hands Hono a built-in Request; the Node adapter does not, so test it too.
    const server = startHttpServer(app.fetch, { PORT: '0', HOST: '127.0.0.1' });
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const body = JSON.stringify({ blogId });
      const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const outgoing = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/studio/api/sessions',
            headers: { ...appHost, Cookie: cookie, 'Content-Type': 'application/json' },
          },
          (incoming) => {
            let text = '';
            incoming.on('data', (chunk: Buffer) => (text += chunk.toString()));
            incoming.on('end', () => {
              resolve({ status: incoming.statusCode ?? 0, text });
            });
          },
        );
        outgoing.on('error', reject);
        outgoing.end(body);
      });
      expect(response.status).toBe(201);
      expect(JSON.parse(response.text)).toHaveProperty('previewBase');
      // A body without Content-Length goes through the body limit's re-wrap of the request.
      const revoke = await new Promise<number>((resolve, reject) => {
        const outgoing = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'DELETE',
            path: '/api/agent/v2/session',
            headers: {
              ...appHost,
              Authorization: 'Bearer vla_unknown',
              'Transfer-Encoding': 'chunked',
            },
          },
          (incoming) => {
            incoming.resume();
            incoming.on('end', () => {
              resolve(incoming.statusCode ?? 0);
            });
          },
        );
        outgoing.on('error', reject);
        outgoing.end();
      });
      expect(revoke).toBe(401);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('keeps the V2 design routes and preview cookies retired', async () => {
    for (const path of ['/actions/design/apply', '/api/design/preview', '/actions/design/generate'])
      expect((await form(path, {})).status).toBe(404);
    expect((await page('/preview-access/anything')).status).toBe(404);
  });

  it('sends the old /editor address to the dashboard', async () => {
    const moved = await page('/editor?previewPath=%2Fblog%2F');
    expect(moved.status).toBe(301);
    expect(moved.headers.get('Location')).toBe('/dashboard?previewPath=%2Fblog%2F');
    expect((await page('/dashboard')).status).toBe(200);
  });

  it('looks at HackMD when the dashboard opens, and syncs only what changed', async () => {
    const listed = [
      { id: 'one', title: 'First steep', permalink: 'first-steep', day: 2 },
      { id: 'two', title: 'Second steep', permalink: 'second-steep', day: 3 },
    ];
    let down = false;
    let downloads = 0;
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (!target.startsWith(config.hackmdBaseUrl)) return realFetch(input, init);
      if (down) return Promise.resolve(new Response(null, { status: 404 }));
      if (target.includes('/info/'))
        return Promise.resolve(Response.json({ user: { displayName: 'Alice' } }));
      if (target.endsWith('/overview'))
        return Promise.resolve(
          Response.json({
            notes: listed.map(({ day, ...note }) => ({
              ...note,
              tags: [],
              publishType: 'view',
              publishedAt: `2026-01-0${String(day)}T00:00:00Z`,
              lastchangeAt: `2026-01-0${String(day)}T00:00:00Z`,
            })),
          }),
        );
      downloads += 1;
      return Promise.resolve(new Response('Green tea.'));
    });
    const fromHackMd = new AppOperationExecutor(
      database,
      new FilesystemArtifactStore(join(directory, 'objects')),
      config,
      v3,
    );
    const check = async (again = true) => {
      if (again)
        await database.db.delete(rateLimit).where(eq(rateLimit.key, `hackmd-check:${blogId}`));
      const response = await form('/actions/blog/check', {});
      const result = (await response.json()) as { status?: string; pollUrl?: string };
      while (queued.length) await fromHackMd.execute(queued.shift() ?? '');
      return result.pollUrl ? 'synced' : result.status;
    };
    const slugs = async () =>
      (await database.getBlog(blogId))?.contentManifest?.map(
        (post) => `${post.slug}:${post.included ? 'in' : 'out'}`,
      );
    try {
      expect(await (await page('/dashboard')).text()).toContain(
        'data-auto-check="/actions/blog/check"',
      );
      // The last sync did not keep HackMD's list, so the first look syncs.
      expect(await check()).toBe('synced');
      expect(await slugs()).toEqual(['second-steep:in', 'first-steep:in']);
      const before = downloads;
      expect(await check()).toBe('unchanged');
      expect(await check(false)).toBe('skipped');
      expect(downloads).toBe(before);

      // A note that comes in while the article list is open is not left out by saving that list.
      listed.push({ id: 'three', title: 'Third steep', permalink: 'third-steep', day: 4 });
      expect(await check()).toBe('synced');
      const saved = await form('/actions/blog/selection', {
        listed: 'second-steep,first-steep',
        'article:first-steep': 'included',
      });
      expect(saved.status).toBe(202);
      while (queued.length) await fromHackMd.execute(queued.shift() ?? '');
      expect(await slugs()).toEqual(['third-steep:in', 'second-steep:out', 'first-steep:in']);
      expect(await check()).toBe('unchanged');

      // When HackMD does not answer, nothing changes and no error is kept.
      down = true;
      expect(await check()).toBe('unavailable');
      expect((await database.getBlog(blogId))?.lastError).toBeNull();
      expect((await app.request('/actions/blog/check', { method: 'POST' })).status).not.toBe(200);
    } finally {
      spy.mockRestore();
    }
  });
});

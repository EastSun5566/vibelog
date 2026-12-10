import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inArray, like } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ContentSourceName } from '@vibelog/engine';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { loadAppConfig } from '../src/config.js';
import { AppDatabase } from '../src/database.js';
import { createApp } from '../src/index.js';
import { AppOperationExecutor } from '../src/jobs.js';
import type { TransactionalEmailSender } from '../src/ports/transactional-email.js';
import { user, verification } from '../src/schema.js';
import { createV3Runtime, type V3Runtime } from '../src/v3/runtime.js';

const url = process.env.TEST_DATABASE_URL;
const THEME = 'styles/theme.css';

interface Writer {
  email: string;
  cookie: string;
  csrfToken: string;
  userId: string;
  username: string;
  blogId: string;
}
interface OpenedSession {
  session: { id: string; sequence: number; files: Record<string, string> };
  previewBase: string;
}

/**
 * Security regressions across tenants (spec §21): one writer cannot read, preview, change,
 * generate for, publish or restore another writer's blog, and nobody can without a session.
 */
describe.skipIf(!url)('tenant isolation and authorization', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  const config = loadAppConfig({
    APP_ORIGIN: 'http://vibelog.localhost:3000',
    DATABASE_URL: url ?? 'postgresql://unused',
    BETTER_AUTH_SECRET: 'security-test-secret-at-least-thirty-two-characters',
    OBJECT_STORE: 'filesystem',
    OBJECT_STORE_DIRECTORY: '/unused',
    EMAIL_PROVIDER: 'mailpit',
    MAILPIT_API_URL: 'http://localhost:8025',
    EMAIL_FROM: 'login@example.com',
  });
  const send = vi.fn<TransactionalEmailSender['sendMagicLink']>(() => Promise.resolve());
  const appHost = { Host: 'vibelog.localhost:3000', Origin: config.appOrigin };
  const previewHost = new URL(config.previewOrigin).host;
  const emails: string[] = [];
  let directory: string;
  let v3: V3Runtime;
  let executor: AppOperationExecutor;
  let app: ReturnType<typeof createApp>['app'];
  let alice: Writer;
  let mallory: Writer;
  const queued: string[] = [];

  const as = (writer: Writer | null, path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: {
        ...appHost,
        ...(writer ? { Cookie: writer.cookie } : {}),
        ...(init.headers as Record<string, string>),
      },
    });
  const json = (writer: Writer | null, path: string, body: unknown, method = 'POST') =>
    as(writer, path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const form = (writer: Writer, path: string, fields: Record<string, string>) =>
    as(writer, path, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ csrfToken: writer.csrfToken, ...fields }),
    });
  const drain = async () => {
    while (queued.length) {
      const id = queued.shift();
      if (id) await executor.execute(id);
    }
  };

  async function signUp(name: string): Promise<Writer> {
    const email = `${name}-${randomUUID()}@example.com`;
    emails.push(email);
    send.mockClear();
    await app.request('/api/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { ...appHost, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, callbackURL: '/dashboard' }),
    });
    const link = send.mock.calls[0]?.[0].url;
    if (!link) throw new Error('No sign-in link');
    const signedIn = await app.request(link, { headers: appHost });
    const sessionCookie = signedIn.headers
      .getSetCookie()
      .find((value) => value.startsWith('vibelog.session_token='));
    if (!sessionCookie) throw new Error('No session cookie');
    // Host-only: the browser never sends the app session to the preview or blog hosts.
    expect(sessionCookie.toLowerCase()).not.toContain('domain=');
    const cookie = sessionCookie.split(';')[0] ?? '';
    const session = (await (
      await app.request('/api/session', { headers: { ...appHost, Cookie: cookie } })
    ).json()) as { user: { id: string }; csrfToken: string };
    const username = `${name}-${session.user.id.slice(0, 8).toLowerCase()}`;
    // One verified blog per HackMD account: a name of its own keeps parallel test files apart.
    const created = await database.createBlog(session.user.id, username, username);
    await executor.execute(created.operation.id);
    await database.verifyBlogHackmd(session.user.id, created.blog.id, username);
    return {
      email,
      cookie,
      csrfToken: session.csrfToken,
      userId: session.user.id,
      username,
      blogId: created.blog.id,
    };
  }

  beforeAll(async () => {
    await migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    });
    directory = await mkdtemp(join(tmpdir(), 'vibelog-security-'));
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
        getAuthor: () => Promise.resolve({ name: 'Writer', bio: '' }),
        getPosts: () =>
          Promise.resolve({
            posts: [
              {
                id: 'one',
                title: 'Private draft notes',
                slug: 'private-draft-notes',
                date: '2026-01-02T00:00:00.000Z',
                content: '# Private draft notes\n\nNot for other writers.',
                tags: [],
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
          for (const writer of [alice, mallory]) {
            if (!writer) continue;
            const operation = await database.getActiveOperation(writer.blogId, writer.userId);
            if (operation?.status === 'queued' && !queued.includes(operation.id))
              queued.push(operation.id);
          }
          return queued.length;
        },
      },
      v3,
    }).app;
    alice = await signUp('alice');
    mallory = await signUp('mallory');
  });
  afterAll(async () => {
    await v3.close();
    for (const email of emails) {
      await database.db.delete(verification).where(like(verification.value, `%${email}%`));
    }
    await database.db.delete(user).where(inArray(user.email, emails));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('keeps one writer out of another writer’s Studio sessions and generations', async () => {
    // Alice opens a session, edits it and starts a generation.
    const opened = await json(alice, '/studio/api/sessions', { blogId: alice.blogId });
    expect(opened.status).toBe(201);
    const { session } = (await opened.json()) as OpenedSession;
    const started = await json(alice, `/studio/api/sessions/${session.id}/generations`, {
      prompt: 'A warmer palette',
    });
    expect(started.status).toBe(202);
    const { generation } = (await started.json()) as { generation: { id: string } };

    // Mallory cannot open a session on Alice's blog, nor use Alice's session or generation.
    expect((await json(mallory, '/studio/api/sessions', { blogId: alice.blogId })).status).toBe(
      404,
    );
    const sessionPath = `/studio/api/sessions/${session.id}`;
    const attempts: [string, Promise<Response> | Response][] = [
      ['read', as(mallory, sessionPath)],
      [
        'change',
        json(mallory, `${sessionPath}/changes`, {
          expectedSequence: session.sequence,
          changes: [{ type: 'write', path: THEME, content: 'body { color: red }' }],
        }),
      ],
      ['navigate', json(mallory, `${sessionPath}/navigate`, { path: '/' })],
      ['save', json(mallory, `${sessionPath}/save`, { expectedSequence: session.sequence })],
      ['undo', json(mallory, `${sessionPath}/undo`, {})],
      ['history', as(mallory, `${sessionPath}/history`)],
      ['discard', json(mallory, `${sessionPath}/discard`, {})],
      ['close', as(mallory, sessionPath, { method: 'DELETE' })],
      ['generate', json(mallory, `${sessionPath}/generations`, { prompt: 'Make it mine' })],
      ['read generation', as(mallory, `/studio/api/generations/${generation.id}`)],
      ['events', as(mallory, `/studio/api/generations/${generation.id}/events`)],
      ['cancel', json(mallory, `/studio/api/generations/${generation.id}/cancel`, {})],
      ['accept', json(mallory, `/studio/api/generations/${generation.id}/accept`, {})],
    ];
    for (const [name, attempt] of attempts) {
      const response = await attempt;
      expect([403, 404], `${name}: ${String(response.status)}`).toContain(response.status);
      expect(await response.text()).not.toContain('Private draft notes');
    }
    // Alice's session and generation are untouched.
    const after = (await (await as(alice, sessionPath)).json()) as {
      session: { sequence: number };
    };
    expect(after.session.sequence).toBe(session.sequence);
    const still = (await (await as(alice, `/studio/api/generations/${generation.id}`)).json()) as {
      generation: { status: string };
    };
    expect(still.generation.status).not.toBe('cancelled');
    await json(alice, `/studio/api/generations/${generation.id}/cancel`, {});
  });

  it('refuses Studio work without a session or from another origin', async () => {
    const opened = (await (
      await json(alice, '/studio/api/sessions', { blogId: alice.blogId })
    ).json()) as OpenedSession;
    const path = `/studio/api/sessions/${opened.session.id}/generations`;
    expect((await json(null, '/studio/api/sessions', { blogId: alice.blogId })).status).toBe(401);
    expect((await json(null, path, { prompt: 'x' })).status).toBe(401);
    expect((await as(null, '/studio/')).status).not.toBe(200);
    const foreign = await app.request(path, {
      method: 'POST',
      headers: {
        Host: appHost.Host,
        Cookie: alice.cookie,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'x' }),
    });
    expect(foreign.status).toBe(403);
    // No Origin at all (a form from a page that strips it) is not same-origin either.
    const bare = await app.request(path, {
      method: 'POST',
      headers: { Host: appHost.Host, Cookie: alice.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'x' }),
    });
    expect(bare.status).toBe(403);
  });

  it('serves previews only to holders of the capability URL, only on the preview host', async () => {
    const opened = (await (
      await json(alice, '/studio/api/sessions', { blogId: alice.blogId })
    ).json()) as OpenedSession;
    const base = new URL(opened.previewBase);
    const preview = (path: string, host = previewHost) =>
      app.request(path, { headers: { Host: host } });
    const own = await preview(`${base.pathname}/${String(opened.session.sequence)}/`);
    expect(own.status).toBe(200);
    expect(await own.text()).toContain('Private draft notes');

    const token = base.pathname.split('/').at(-1) ?? '';
    expect(token.length).toBeGreaterThanOrEqual(32);
    const tampered = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
    for (const path of [
      `/s/${tampered}/${String(opened.session.sequence)}/`,
      `/s/${opened.session.id}/${String(opened.session.sequence)}/`,
      `/s/../${String(opened.session.sequence)}/`,
      '/s/',
    ]) {
      const response = await preview(path);
      expect([400, 404], path).toContain(response.status);
      expect(await response.text()).not.toContain('Private draft notes');
    }
    // The capability URL does not work on the app host or another writer's blog host.
    for (const host of [appHost.Host, `${mallory.username}.vibelog.localhost:3000`]) {
      const response = await preview(`${base.pathname}/${String(opened.session.sequence)}/`, host);
      expect(await response.text()).not.toContain('Private draft notes');
    }
    // Closing the session ends the capability.
    expect(
      (await as(alice, `/studio/api/sessions/${opened.session.id}`, { method: 'DELETE' })).ok,
    ).toBe(true);
    expect(
      (await preview(`${base.pathname}/${String(opened.session.sequence)}/`)).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('lets a writer publish and restore only their own blog', async () => {
    expect((await form(alice, '/actions/publish', { expectedLiveId: '' })).status).toBe(202);
    await drain();
    const released = await database.getActiveRelease(alice.blogId);
    expect(released).not.toBeNull();

    // Mallory's actions only ever reach Mallory's blog.
    const restore = await form(mallory, `/actions/releases/${released?.id ?? ''}/activate`, {});
    expect(restore.status).toBeGreaterThanOrEqual(400);
    expect(await database.getActiveRelease(mallory.blogId)).toBeNull();
    expect((await database.getActiveRelease(alice.blogId))?.id).toBe(released?.id);

    // Without the CSRF token, from another origin, or signed out: refused, nothing queued.
    const before = await database.getActiveOperation(mallory.blogId, mallory.userId);
    const noToken = await as(mallory, '/actions/publish', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ expectedLiveId: '' }),
    });
    expect(noToken.status).toBe(403);
    const crossSite = await app.request('/actions/publish', {
      method: 'POST',
      headers: {
        Host: appHost.Host,
        Origin: 'https://evil.example',
        Cookie: mallory.cookie,
        Accept: 'application/json',
      },
      body: new URLSearchParams({ csrfToken: mallory.csrfToken, expectedLiveId: '' }),
    });
    expect(crossSite.status).toBe(403);
    const anonymous = await as(null, '/actions/publish', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ csrfToken: mallory.csrfToken, expectedLiveId: '' }),
    });
    // Signed out: sent to sign in, nothing queued.
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get('location')).toContain('/auth/login');
    // Another writer's CSRF token is not valid for this session.
    const wrongToken = await as(mallory, '/actions/publish', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ csrfToken: alice.csrfToken, expectedLiveId: '' }),
    });
    expect(wrongToken.status).toBe(403);
    expect(await database.getActiveOperation(mallory.blogId, mallory.userId)).toEqual(before);
  });

  it('keeps one writer’s dashboard, exports and blog data out of another’s requests', async () => {
    const dashboard = await (await as(mallory, '/dashboard')).text();
    expect(dashboard).toContain(mallory.username);
    expect(dashboard).not.toContain(alice.username);
    expect(dashboard).not.toContain(alice.blogId);
    // The Studio page names only the signed-in writer's blog, whatever is asked for.
    const studio = await as(mallory, `/studio/?blog=${alice.blogId}`);
    expect(await studio.text()).not.toContain(alice.blogId);
  });
});

/** SSRF (spec §21): the server fetches only the configured HackMD origin, by a checked name. */
describe('outbound requests', () => {
  it('accepts only plain HackMD names, which cannot change the host or path', async () => {
    const { hackmdNameSchema } = await import('../src/profile-preview.js');
    for (const name of [
      'evil.example/x',
      'a/b',
      'x@evil.example',
      'x:80',
      'x?y',
      'x#y',
      '%2e%2e',
      'a\\b',
      ' x',
      'x\n',
      '',
    ])
      expect(hackmdNameSchema.safeParse(name).success, name).toBe(false);
    // An accepted name is one path segment after `@` on the HackMD origin.
    for (const name of ['writer', '..', 'a.b_c-d', '張三']) {
      const parsed = hackmdNameSchema.parse(name);
      const target = new URL(`https://hackmd.io/api/@${parsed}/overview`);
      expect(target.origin).toBe('https://hackmd.io');
      expect(target.pathname.split('/')).toHaveLength(4);
    }
  });
});

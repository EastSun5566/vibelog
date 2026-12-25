import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  GenerationError,
  isTerminal,
  isTerminalEvent,
  MAX_CHANGES,
  MAX_STYLE_DRAFT_LENGTH,
  SCOPE_LIMITS,
  PreviewError,
  type BlogDna,
  type GenerationEvent,
  type GenerationService,
  type GenerationStore,
  type PreviewService,
} from '@vibelog/core';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { escapeHtml } from './html.js';

/** Who is asking; the app answers from its own session, the dev host with a fixed user. */
export interface StudioUser {
  userId: string;
  /** Blogs this user may edit. */
  blogIds: readonly string[];
}

/** What publishing from the Studio would do, read when the writer asks to publish. */
export interface StudioPublication {
  /** The blog's public address, as text and as a link. */
  address: string;
  url: string;
  /** The release the public sees now, or null before the first one. */
  liveId: string | null;
  /** The articles the draft includes, and whether they differ from the live ones. */
  articles: number;
  articlesChanged: boolean;
  /** The live site already shows the saved draft. */
  upToDate: boolean;
  /** Where to prove the HackMD account first, when that is still missing. */
  verifyUrl: string | null;
}

export interface StudioPublishing {
  read(userId: string, blogId: string): Promise<StudioPublication | null>;
  /** Publishes the saved draft, unless another release went live after `expectedLiveId`. */
  start(
    userId: string,
    blogId: string,
    expectedLiveId: string | null,
  ): Promise<{ operationId: string } | { error: string; code: string }>;
  status(
    userId: string,
    operationId: string,
  ): Promise<{ status: 'queued' | 'running' | 'succeeded' | 'failed'; message: string } | null>;
}

export interface StudioAppOptions {
  service: PreviewService;
  /** This Studio's own origin, e.g. `https://vibelog.example.com`; checked on every write. */
  studioOrigin: string;
  /** Where previews are served from: a different origin (ADR-020). */
  previewOrigin: string;
  authenticate: (request: Request) => Promise<StudioUser | null>;
  /** The built client: `studio.js` and `studio.css`. */
  clientDir: string;
  /** AI generation; without it the Studio has no AI panel. */
  generations?: {
    service: GenerationService;
    /** Read for the event stream; the service checks who may see a generation first. */
    store: GenerationStore;
  };
  /** Publishing the draft; without it the Studio has no Publish button. */
  publishing?: StudioPublishing;
  /** Where the Studio's bar links back to, e.g. the application's dashboard. */
  homeUrl?: string;
  /** The look a blog's notes suggest, shown in the Style panel (ADR-036). */
  blogDna?: (blogId: string) => Promise<BlogDna | null>;
  /** How long an idle event stream waits before a keep-alive comment. */
  keepAliveMs?: number;
}

const pathSchema = z.string().min(1).max(256);
const changeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('write'), path: pathSchema, content: z.string().max(512 * 1024) }),
  z.object({
    type: z.literal('replace'),
    path: pathSchema,
    oldText: z
      .string()
      .min(1)
      .max(512 * 1024),
    newText: z.string().max(512 * 1024),
  }),
  z.object({ type: z.literal('delete'), path: pathSchema }),
]);
const schemas = {
  open: z.object({ blogId: z.string().min(1).max(128) }),
  changes: z.object({
    expectedSequence: z.number().int().min(0),
    changes: z.array(changeSchema).min(1).max(MAX_CHANGES),
  }),
  styleDraft: z.object({ css: z.string().max(MAX_STYLE_DRAFT_LENGTH) }),
  navigate: z.object({ path: z.string().min(1).max(2048).startsWith('/') }),
  save: z.object({ expectedSequence: z.number().int().min(0) }),
  move: z.object({ discard: z.boolean().optional() }),
  restore: z.object({ revisionId: z.string().min(1).max(128), discard: z.boolean().optional() }),
  publish: z.object({ expectedLiveId: z.uuid().nullable() }),
  generate: z.object({
    prompt: z.string().trim().min(1).max(4000),
    discard: z.boolean().optional(),
    /** The element the writer picked in the preview (ADR-039). */
    scope: z
      .object({
        route: z.string().min(1).max(SCOPE_LIMITS.route).startsWith('/'),
        target: z.string().min(1).max(SCOPE_LIMITS.target),
        label: z.string().min(1).max(SCOPE_LIMITS.label),
        text: z.string().max(SCOPE_LIMITS.text),
        selectors: z
          .array(z.string().min(1).max(SCOPE_LIMITS.selector))
          .max(SCOPE_LIMITS.selectors),
      })
      .optional(),
  }),
};

const STATUS: Record<PreviewError['code'] | GenerationError['code'], 404 | 409 | 422 | 429> = {
  'not-found': 404,
  conflict: 409,
  'draft-changed': 409,
  'content-changed': 409,
  'generation-running': 409,
  busy: 409,
  'not-recoverable': 409,
  'unsaved-changes': 409,
  'nothing-to-undo': 409,
  'nothing-to-redo': 409,
  'invalid-route': 422,
  'quota-exceeded': 429,
};

/**
 * The Studio: its page, its client and a JSON API over the preview service. Mount it under a
 * path of the application, e.g. `app.route('/studio', createStudioApp(…))`. Generated design
 * output is never served from here: the preview iframe loads it from the preview origin.
 */
export function createStudioApp(
  options: StudioAppOptions,
): Hono<{ Variables: { user: StudioUser } }> {
  const studioOrigin = new URL(options.studioOrigin).origin;
  const previewOrigin = new URL(options.previewOrigin).origin;
  const { service } = options;
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    // CodeMirror and React set styles at runtime; no design output runs on this origin.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    `frame-src ${previewOrigin}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  const secure = {
    'Content-Security-Policy': policy,
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  const assets = new Map<string, Promise<string>>();
  const asset = (name: string) => {
    let body = assets.get(name);
    if (!body) {
      body = readFile(join(options.clientDir, name), 'utf8');
      assets.set(name, body);
      body.catch(() => assets.delete(name));
    }
    return body;
  };

  const app = new Hono<{ Variables: { user: StudioUser } }>();
  app.use('*', async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(secure))
      if (!c.res.headers.has(name)) c.res.headers.set(name, value);
  });

  app.get('/assets/:name{studio\\.(?:js|css)}', async (c) => {
    const name = c.req.param('name');
    try {
      return c.body(await asset(name), 200, {
        'Content-Type': name.endsWith('.js')
          ? 'text/javascript; charset=utf-8'
          : 'text/css; charset=utf-8',
      });
    } catch {
      return c.text('The Studio client is not built', 503);
    }
  });

  app.use('*', async (c, next) => {
    const user = await options.authenticate(c.req.raw);
    if (!user) return c.json({ error: 'Sign in to use the Studio' }, 401);
    c.set('user', user);
    // Writes come only from the Studio page itself: same origin and JSON.
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      if (c.req.header('Origin') !== studioOrigin)
        return c.json({ error: 'Cross-origin request refused' }, 403);
      if (
        c.req.method !== 'DELETE' &&
        !c.req.header('Content-Type')?.startsWith('application/json')
      )
        return c.json({ error: 'Send JSON' }, 415);
    }
    await next();
  });

  app.get('/', async (c) => {
    const user = c.get('user');
    const requested = c.req.query('blog');
    const blogId = requested ?? user.blogIds[0];
    if (!blogId || !user.blogIds.includes(blogId)) return c.text('No blog to edit', 404);
    const dna = (await options.blogDna?.(blogId)) ?? null;
    return c.html(
      `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content">
<title>Studio · VibeLog</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="assets/studio.css">
<script type="module" src="assets/studio.js"></script>
</head>
<body>
<div id="studio" data-blog="${escapeHtml(blogId)}" data-preview-origin="${escapeHtml(previewOrigin)}" data-ai="${options.generations ? 'true' : 'false'}" data-publish="${options.publishing ? 'true' : 'false'}"${options.homeUrl ? ` data-home="${escapeHtml(options.homeUrl)}"` : ''}${dna ? ` data-dna="${escapeHtml(JSON.stringify(dna))}"` : ''}></div>
</body>
</html>
`,
    );
  });

  const body = async <T>(c: Context, schema: z.ZodType<T>): Promise<T | Response> => {
    let json: unknown;
    try {
      json = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success)
      return c.json({ error: 'Invalid request', issues: parsed.error.issues }, 400);
    return parsed.data;
  };
  const failed = (c: Context, cause: unknown) => {
    if (cause instanceof PreviewError || cause instanceof GenerationError)
      return c.json({ error: cause.message, code: cause.code }, STATUS[cause.code]);
    throw cause;
  };
  const attempt = async (c: Context, work: () => Promise<Response>) => {
    try {
      return await work();
    } catch (cause) {
      return failed(c, cause);
    }
  };

  const { publishing } = options;
  if (publishing) {
    app.get('/api/blogs/:blogId/publication', async (c) => {
      const user = c.get('user');
      const blogId = c.req.param('blogId');
      const publication = user.blogIds.includes(blogId)
        ? await publishing.read(user.userId, blogId)
        : null;
      return publication ? c.json({ publication }) : c.json({ error: 'Not your blog' }, 404);
    });
    app.post('/api/blogs/:blogId/publication', async (c) => {
      const input = await body(c, schemas.publish);
      if (input instanceof Response) return input;
      const user = c.get('user');
      const blogId = c.req.param('blogId');
      if (!user.blogIds.includes(blogId)) return c.json({ error: 'Not your blog' }, 404);
      const started = await publishing.start(user.userId, blogId, input.expectedLiveId);
      return 'error' in started ? c.json(started, 409) : c.json(started, 202);
    });
    app.get('/api/publications/:id', async (c) => {
      const id = z.uuid().safeParse(c.req.param('id'));
      const status = id.success ? await publishing.status(c.get('user').userId, id.data) : null;
      return status ? c.json(status) : c.json({ error: 'Not found' }, 404);
    });
  }

  app.post('/api/sessions', async (c) => {
    const input = await body(c, schemas.open);
    if (input instanceof Response) return input;
    const user = c.get('user');
    if (!user.blogIds.includes(input.blogId)) return c.json({ error: 'Not your blog' }, 404);
    const { token, session } = await service.open({ userId: user.userId, blogId: input.blogId });
    return c.json({ session, previewBase: `${previewOrigin}/s/${token}` }, 201);
  });

  app.get('/api/sessions/:id', (c) =>
    attempt(c, async () =>
      c.json({ session: await service.get(c.req.param('id'), c.get('user').userId) }),
    ),
  );

  app.post('/api/sessions/:id/changes', async (c) => {
    const input = await body(c, schemas.changes);
    if (input instanceof Response) return input;
    return attempt(c, async () => {
      const { result, session } = await service.apply(
        c.req.param('id'),
        c.get('user').userId,
        input,
      );
      const status = result.ok ? 200 : result.conflict ? 409 : 422;
      return c.json(
        {
          ok: result.ok,
          conflict: !result.ok && result.conflict,
          diagnostics: result.diagnostics,
          session,
        },
        status,
      );
    });
  });

  // The stylesheets the AI is still writing, checked before the preview adopts them (ADR-034).
  app.post('/api/sessions/:id/style-draft', async (c) => {
    const input = await body(c, schemas.styleDraft);
    if (input instanceof Response) return input;
    return attempt(c, async () =>
      c.json(await service.checkStyleDraft(c.req.param('id'), c.get('user').userId, input.css)),
    );
  });

  app.post('/api/sessions/:id/navigate', async (c) => {
    const input = await body(c, schemas.navigate);
    if (input instanceof Response) return input;
    return attempt(c, async () =>
      c.json({
        session: await service.navigate(c.req.param('id'), c.get('user').userId, input.path),
      }),
    );
  });

  app.post('/api/sessions/:id/save', async (c) => {
    const input = await body(c, schemas.save);
    if (input instanceof Response) return input;
    return attempt(c, async () =>
      c.json(await service.save(c.req.param('id'), c.get('user').userId, input)),
    );
  });

  for (const action of ['undo', 'redo'] as const)
    app.post(`/api/sessions/:id/${action}`, async (c) => {
      const input = await body(c, schemas.move);
      if (input instanceof Response) return input;
      return attempt(c, async () =>
        c.json({ session: await service[action](c.req.param('id'), c.get('user').userId, input) }),
      );
    });

  app.post('/api/sessions/:id/restore', async (c) => {
    const input = await body(c, schemas.restore);
    if (input instanceof Response) return input;
    return attempt(c, async () =>
      c.json(
        await service.restore(c.req.param('id'), c.get('user').userId, input.revisionId, {
          discard: input.discard,
        }),
      ),
    );
  });

  // What can be read from the design's CSS about how readable it is (ADR-040).
  app.get('/api/sessions/:id/readability', (c) =>
    attempt(c, async () =>
      c.json(await service.readability(c.req.param('id'), c.get('user').userId)),
    ),
  );

  // Which posts the Studio measures against the design (ADR-042).
  app.get('/api/sessions/:id/posts-to-check', (c) =>
    attempt(c, async () =>
      c.json({ posts: await service.postsToCheck(c.req.param('id'), c.get('user').userId) }),
    ),
  );

  app.get('/api/sessions/:id/history', (c) =>
    attempt(c, async () =>
      c.json({
        revisions: await service.history(c.req.param('id'), c.get('user').userId, { limit: 50 }),
      }),
    ),
  );

  app.get('/api/sessions/:id/revisions/:revisionId/diff', (c) =>
    attempt(c, async () =>
      c.json({
        files: await service.diff(
          c.req.param('id'),
          c.get('user').userId,
          c.req.param('revisionId'),
        ),
      }),
    ),
  );

  app.get('/api/sessions/:id/revisions/:revisionId/files', (c) =>
    attempt(c, async () =>
      c.json(
        await service.revisionFiles(
          c.req.param('id'),
          c.get('user').userId,
          c.req.param('revisionId'),
        ),
      ),
    ),
  );

  app.post('/api/sessions/:id/discard', (c) =>
    attempt(c, async () =>
      c.json({ session: await service.discard(c.req.param('id'), c.get('user').userId) }),
    ),
  );

  const { generations } = options;
  if (generations) {
    const keepAliveMs = options.keepAliveMs ?? 15_000;
    app.post('/api/sessions/:id/generations', async (c) => {
      const input = await body(c, schemas.generate);
      if (input instanceof Response) return input;
      return attempt(c, async () =>
        c.json(
          {
            generation: await generations.service.start({
              previewSessionId: c.req.param('id'),
              userId: c.get('user').userId,
              prompt: input.prompt,
              discard: input.discard,
              scope: input.scope ?? null,
            }),
          },
          202,
        ),
      );
    });

    app.get('/api/generations/:id', (c) =>
      attempt(c, async () =>
        c.json({
          generation: await generations.service.get(c.req.param('id'), c.get('user').userId),
        }),
      ),
    );

    for (const action of ['cancel', 'accept'] as const)
      app.post(`/api/generations/:id/${action}`, (c) =>
        attempt(c, async () =>
          c.json({
            generation: await generations.service[action](c.req.param('id'), c.get('user').userId),
          }),
        ),
      );

    // Server-sent events: `id` is the event's sequence number, so a reconnecting EventSource
    // resumes with Last-Event-ID. A `reset` event means older events are gone: the client
    // reloads the generation and its session, then follows the events that remain.
    app.get('/api/generations/:id/events', (c) =>
      attempt(c, async () => {
        const id = c.req.param('id');
        const userId = c.get('user').userId;
        await generations.service.get(id, userId);
        const resume = Number(c.req.header('Last-Event-ID') ?? c.req.query('after') ?? 0);
        let cursor = Number.isSafeInteger(resume) && resume > 0 ? resume : 0;
        return streamSSE(c, async (stream) => {
          const controller = new AbortController();
          stream.onAbort(() => {
            controller.abort();
          });
          const send = (event: GenerationEvent) =>
            stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
          const reset = async () => {
            const generation = await generations.service.get(id, userId);
            await stream.writeSSE({ event: 'reset', data: JSON.stringify({ generation }) });
            return generation;
          };
          while (!controller.signal.aborted) {
            const { events, firstSeq } = await generations.store.events(id, cursor, 200);
            if (firstSeq !== null && firstSeq > cursor + 1) {
              await reset();
              cursor = firstSeq - 1;
              continue;
            }
            for (const event of events) {
              await send(event);
              cursor = event.seq;
              if (isTerminalEvent(event)) return;
            }
            if (events.length > 0) continue;
            const generation = await generations.service.get(id, userId);
            if (isTerminal(generation.status)) {
              // Finished, and its events are gone: the snapshot is all there is.
              await reset();
              return;
            }
            const before = cursor;
            await generations.store.wait(id, cursor, {
              signal: controller.signal,
              timeoutMs: keepAliveMs,
            });
            const { events: arrived } = await generations.store.events(id, before, 1);
            if (arrived.length === 0 && !controller.signal.aborted)
              await stream.write(': keep-alive\n\n');
          }
        });
      }),
    );
  }

  app.delete('/api/sessions/:id', (c) =>
    attempt(c, async () => {
      await service.close(c.req.param('id'), c.get('user').userId);
      return c.body(null, 204);
    }),
  );

  return app;
}

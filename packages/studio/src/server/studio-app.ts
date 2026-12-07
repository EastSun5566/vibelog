import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_CHANGES, PreviewError, type PreviewService } from '@vibelog/engine';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { escapeHtml } from './html.js';

/** Who is asking; the app answers from its own session (Phase 7), the dev host with a fixed user. */
export interface StudioUser {
  userId: string;
  /** Blogs this user may edit. */
  blogIds: readonly string[];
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
  navigate: z.object({ path: z.string().min(1).max(2048).startsWith('/') }),
  save: z.object({ expectedSequence: z.number().int().min(0) }),
  move: z.object({ discard: z.boolean().optional() }),
  restore: z.object({ revisionId: z.string().min(1).max(128), discard: z.boolean().optional() }),
};

const STATUS: Record<PreviewError['code'], 404 | 409 | 422> = {
  'not-found': 404,
  conflict: 409,
  'draft-changed': 409,
  'unsaved-changes': 409,
  'nothing-to-undo': 409,
  'nothing-to-redo': 409,
  'invalid-route': 422,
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

  app.get('/', (c) => {
    const user = c.get('user');
    const requested = c.req.query('blog');
    const blogId = requested ?? user.blogIds[0];
    if (!blogId || !user.blogIds.includes(blogId)) return c.text('No blog to edit', 404);
    return c.html(
      `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Studio · VibeLog</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="assets/studio.css">
<script type="module" src="assets/studio.js"></script>
</head>
<body>
<div id="studio" data-blog="${escapeHtml(blogId)}" data-preview-origin="${escapeHtml(previewOrigin)}"></div>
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
    if (cause instanceof PreviewError)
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

  app.delete('/api/sessions/:id', (c) =>
    attempt(c, async () => {
      await service.close(c.req.param('id'), c.get('user').userId);
      return c.body(null, 204);
    }),
  );

  return app;
}

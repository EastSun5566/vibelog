import { AGENT_API, AGENT_API_V1 } from './agent/contracts.js';
import { withDailyGenerationLimits } from './v3/generation-quota.js';
import { agentRoutes } from './agent/routes.js';
import {
  API_CATALOG_PROFILE,
  agentSkill,
  agentSkillsIndex,
  apiCatalog,
  llmsTxt,
} from './discovery.js';
import { AgentRepository } from './agent/repository.js';
import {
  agentInstructions,
  authorizationPage,
  grantsPage,
  onboardingPrompt,
} from './agent/views.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { blogDna, CONTENT_SECURITY_POLICY, HackMdSource } from '@vibelog/core';
import {
  createPreviewApp,
  createStudioApp,
  STUDIO_CLIENT_DIR,
  type StudioUser,
} from './studio/index.js';
import { createArtifactZip } from './artifact-export.js';
import { findArtifactObject } from './artifact-serving.js';
import { errorPage, wantsPage } from './error-page.js';
import { createAuth, emailRateLimitKey, readSession, type AppVariables } from './auth.js';
import { blogIdentitySchema, blogLanguageSchema, syncOperationIntent } from './blog-sync.js';
import { loadAppConfig, type AppConfig } from './config.js';
import { HackmdTokenError, hackmdTokenIdentity } from './hackmd-identity.js';
import { readNoteList } from './hackmd-note-cache.js';
import {
  AppDatabase,
  BlogAddressTakenError,
  BlogAlreadyExistsError,
  BlogConnectionConflictError,
  HackmdAlreadyClaimedError,
  type BlogRecord,
  type OperationRecord,
  type OperationType,
} from './database.js';
import {
  AppError,
  assertCsrfToken,
  assertMutationOrigin,
  jsonError,
  requestContext,
} from './http.js';
import type { OperationDispatcher, OperationQueue } from './ports/operation-queue.js';
import {
  ProfilePreviewStore,
  hackmdNameSchema,
  isPreviewLabel,
  isReservedBlogHandle,
  previewNameKey,
  subdomainOrigin,
  previewVisitAction,
  type ProfilePreviewRecord,
  hackmdNameFromInput,
} from './profile-preview.js';
import { operationMessage, operationProgress } from './operation-status.js';
import { blocksRequest, maintenanceResponse } from './maintenance.js';
import { createDraftPreviews } from './draft-preview.js';
import type { ArtifactStore } from './ports/artifact-store.js';
import type { TransactionalEmailSender } from './ports/transactional-email.js';
import { editorUrlWithPreviewPath, safePreviewPath } from './preview-path.js';
import { edgeIdentity } from './security/edge-identity.js';
import type { V3Runtime } from './v3/runtime.js';
import {
  deletionPage,
  dashboardPage,
  guidePage,
  landingPage,
  loginPage,
  onboardingPage,
  claimPage,
  operationPage,
  profilePreviewPage,
  type AnalyticsDocumentConfig,
  type DeletionError,
} from './views.js';

const handleInput = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(32)
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/);
const emailInput = z.email().max(320);
const hackmdInput = z.object({
  hackmdUsername: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[\p{L}\p{N}_.-]+$/u),
});
const uuidInput = z.uuid();
const deletionConfirmationInput = z.string().trim().min(1).max(320);
interface AppEnv {
  Variables: AppVariables & { analyticsNonce?: string; frameOrigin?: string };
}
type AppContext = Context<AppEnv>;
interface CreateAppOptions {
  config?: AppConfig;
  database?: AppDatabase;
  artifactStore: ArtifactStore;
  emailSender: TransactionalEmailSender;
  dispatcher: OperationDispatcher;
  /** Sends anonymous preview builds to the worker; null when the worker polls for them. */
  previewQueue?: OperationQueue | null;
  /** The V3 engine: Studio, preview sessions, generations and content. */
  v3: V3Runtime;
}
const formValue = (body: Record<string, string | File>, key: string) =>
  typeof body[key] === 'string' ? body[key] : undefined;
function hostName(c: AppContext): string {
  try {
    return new URL(
      `http://${c.get('edgeHost') ?? c.req.header('host') ?? ''}`,
    ).hostname.toLowerCase();
  } catch {
    return '';
  }
}
function publicUsername(c: AppContext, config: AppConfig): string | null {
  const suffix = `.${config.appHostname}`;
  const host = hostName(c);
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  return /^[a-z0-9-]{3,32}$/.test(label) && !isReservedBlogHandle(label) ? label : null;
}
function previewHostLabel(c: AppContext, config: AppConfig): string | null {
  const suffix = `.${config.appHostname}`;
  const host = hostName(c);
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  return isPreviewLabel(label) ? label : null;
}
function siteUrl(config: AppConfig, username: string): string {
  const origin = new URL(config.appOrigin);
  return `${origin.protocol}//${username}.${origin.hostname}${origin.port ? `:${origin.port}` : ''}`;
}
function releaseEtag(releaseId: string, requestPath: string): string {
  return `"${createHash('sha256').update(releaseId).update('\0').update(requestPath).digest('base64url')}"`;
}
function matchesEtag(value: string | undefined, etag: string): boolean {
  return (
    value?.split(',').some((candidate) => {
      const tag = candidate.trim();
      return tag === '*' || tag === etag || tag === `W/${etag}`;
    }) ?? false
  );
}
function contentType(path: string): string {
  const extension = path.split('.').at(-1)?.toLowerCase();
  return (
    (
      {
        html: 'text/html; charset=utf-8',
        css: 'text/css; charset=utf-8',
        js: 'text/javascript; charset=utf-8',
        json: 'application/json',
        svg: 'image/svg+xml',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        ico: 'image/x-icon',
        xml: 'application/xml; charset=utf-8',
        md: 'text/markdown; charset=utf-8',
        txt: 'text/plain; charset=utf-8',
        wasm: 'application/wasm',
      } as Record<string, string>
    )[extension ?? ''] ?? 'application/octet-stream'
  );
}
async function artifactResponse(
  c: AppContext,
  store: ArtifactStore,
  artifactId: string,
  requestPath: string,
  cache: string,
  etag?: string,
  transformHtml?: (html: string) => string,
): Promise<Response> {
  const found = await findArtifactObject(store, artifactId, requestPath);
  if (!found) {
    // The blog's own "not found" page, for people; other clients get the JSON error.
    const page = wantsPage(c) ? await store.readObject(artifactId, NOT_FOUND_FILE) : null;
    if (!page) throw new AppError('not_found', 'Page not found', 404);
    c.header('Content-Type', contentType(NOT_FOUND_FILE));
    c.header('Cache-Control', 'no-cache');
    return new Response(page.body, { status: 404, headers: c.res.headers });
  }
  const type = found.object.contentType ?? contentType(found.path);
  c.header('Content-Type', type);
  c.header('Cache-Control', cache);
  if (etag) {
    c.header('ETag', etag);
    if (matchesEtag(c.req.header('if-none-match'), etag))
      return new Response(null, { status: 304, headers: c.res.headers });
  }
  if (transformHtml && type.startsWith('text/html'))
    return new Response(transformHtml(await new Response(found.object.body).text()), {
      headers: c.res.headers,
    });
  return new Response(found.object.body, { headers: c.res.headers });
}
/** The page a design draws for addresses its blog does not have. */
const NOT_FOUND_FILE = '404.html';
/** The address the last sign-in link went to, for the page after it. */
const SENT_TO_COOKIE = 'vibelog.sent_to';
/** At most one look at a writer's HackMD list in this time, however often the dashboard asks. */
const HACKMD_CHECK_SECONDS = 60;
const HACKMD_CHECK_TIMEOUT_MS = 10_000;

export function createApp(options: CreateAppOptions) {
  const config = options.config ?? loadAppConfig();
  const appOrigin = new URL(config.appOrigin);
  const database = options.database ?? new AppDatabase(config.databaseUrl);
  const auth = createAuth(database, config, options.emailSender);
  const app = new Hono<AppEnv>();
  const previews = new ProfilePreviewStore(database);
  const { v3 } = options;
  const previewApp = createPreviewApp({ service: v3.preview, studioOrigin: config.appOrigin });
  app.use('*', requestContext());
  app.use('*', edgeIdentity(config.edgeSharedSecret));
  for (const path of ['/auth/*', '/api/auth/*']) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'private, no-store');
      await next();
      c.header('Cache-Control', 'private, no-store');
    });
    app.use(
      path,
      bodyLimit({
        maxSize: 16 * 1024,
        onError: (c) =>
          jsonError(
            c,
            new AppError('payload_too_large', 'Authentication request body exceeds 16 KiB', 413),
          ),
      }),
    );
  }
  const agentBodyLimit: MiddlewareHandler<AppEnv> = (c, next) => {
    const path = c.req.method === 'POST' ? c.req.path.slice(AGENT_API.length) : '';
    // Design changes carry whole files: up to the workspace's 512 KiB, JSON-escaped.
    const limitKiB =
      path === '/design' || path === '/design/validate' ? 1536 : path === '/selection' ? 256 : 64;
    return bodyLimit({
      maxSize: limitKiB * 1024,
      onError: () =>
        Response.json(
          {
            error: {
              code: 'payload_too_large',
              message: `Request body exceeds ${String(limitKiB)} KiB`,
              requestId: randomUUID(),
            },
          },
          { status: 413 },
        ),
    })(c, next);
  };
  app.use(`${AGENT_API}/*`, agentBodyLimit);
  app.use('*', async (c, next) => {
    if (blocksRequest(config.maintenanceStage, 'web', c.req.path))
      return maintenanceResponse(c.req.method);
    await next();
  });
  const problem = (c: AppContext, error: unknown) =>
    wantsPage(c)
      ? errorPage(c, error, {
          appOrigin: config.appOrigin,
          blogHost: !previewHostLabel(c, config) && publicUsername(c, config) !== null,
          // The application frames previews of public notes.
          ...(previewHostLabel(c, config) ? { frameAncestors: config.appOrigin } : {}),
        })
      : jsonError(c, error);
  app.onError((error, c) => problem(c, error));
  app.notFound((c) => problem(c, new AppError('not_found', 'Page not found', 404)));
  app.get('/health', async (c) => {
    await database.ping();
    return c.json({ status: 'ok', service: 'vibelog' });
  });
  app.use('*', async (c, next) => {
    const host = hostName(c);
    if (host === config.appHostname) return next();
    // The preview origin serves only Studio capability URLs; it never sees a session cookie.
    if (host === new URL(config.previewOrigin).hostname) return previewApp.fetch(c.req.raw);
    const previewLabel = previewHostLabel(c, config);
    if (previewLabel) {
      const preview = await previews.getByLabel(previewLabel);
      if (!preview?.draftArtifactId)
        throw new AppError('site_not_found', 'This preview is not ready', 404);
      // Generated from someone's public notes without their consent: never indexed.
      c.header('X-Robots-Tag', 'noindex, nofollow');
      c.header(
        'Content-Security-Policy',
        `${CONTENT_SECURITY_POLICY}; frame-ancestors ${config.appOrigin}`,
      );
      return artifactResponse(
        c,
        options.artifactStore,
        preview.draftArtifactId,
        c.req.path,
        'public, max-age=60',
        releaseEtag(preview.draftArtifactId, c.req.path),
      );
    }
    const username = publicUsername(c, config);
    if (username) {
      const blog = await database.getBlogByUsername(username);
      const release = blog ? await database.getActiveRelease(blog.id) : null;
      if (!release)
        throw new AppError('site_not_found', 'This blog has not been published yet', 404);
      // The policy its pages were validated against (ADR-018).
      c.header('Content-Security-Policy', `${CONTENT_SECURITY_POLICY}; frame-ancestors 'none'`);
      return artifactResponse(
        c,
        options.artifactStore,
        release.artifactId,
        c.req.path,
        'public, no-cache',
        releaseEtag(release.id, c.req.path),
      );
    }
    throw new AppError('unknown_host', 'Unknown VibeLog host', 404);
  });
  app.use('*', async (c, next) => {
    await next();
    // The Studio sets its own, stricter policy.
    if (c.req.path === '/studio' || c.req.path.startsWith('/studio/')) return;
    if (!c.res.headers.get('content-type')?.includes('text/html')) return;
    const nonce = c.get('analyticsNonce');
    const scriptSources = nonce
      ? `'nonce-${nonce}' 'strict-dynamic' 'self' https://www.googletagmanager.com`
      : "'self'";
    const imageSources = nonce
      ? "'self' data: https://*.google-analytics.com https://www.googletagmanager.com"
      : "'self' data:";
    const connectSources = nonce
      ? "'self' https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com"
      : "'self'";
    c.header(
      'Content-Security-Policy',
      `default-src 'self'; script-src ${scriptSources}; style-src 'self'; img-src ${imageSources}; connect-src ${connectSources}; frame-src 'self' ${[config.previewOrigin, c.get('frameOrigin')].filter(Boolean).join(' ')}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
    );
  });
  app.get('/assets/client.js', async (c) => {
    c.header('Content-Type', 'text/javascript; charset=utf-8');
    c.header('Cache-Control', 'no-store');
    return c.body(
      new Uint8Array(await readFile(new URL('../dist/assets/client.js', import.meta.url))),
    );
  });
  app.get('/assets/analytics.js', async (c) => {
    c.header('Content-Type', 'text/javascript; charset=utf-8');
    c.header('Cache-Control', 'no-store');
    return c.body(
      new Uint8Array(await readFile(new URL('../dist/assets/analytics.js', import.meta.url))),
    );
  });
  app.get('/assets/app.css', async (c) => {
    c.header('Content-Type', 'text/css; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    return c.body(
      new Uint8Array(await readFile(new URL('../dist/assets/app.css', import.meta.url))),
    );
  });
  app.get('/assets/logo.svg', async (c) => {
    c.header('Content-Type', 'image/svg+xml');
    c.header('Cache-Control', 'public, max-age=3600');
    return c.body(
      new Uint8Array(await readFile(new URL('../dist/assets/logo.svg', import.meta.url))),
    );
  });
  for (const font of ['newsreader-latin-wght-normal.woff2', 'newsreader-latin-wght-italic.woff2']) {
    app.get(`/assets/fonts/${font}`, async (c) => {
      c.header('Content-Type', 'font/woff2');
      // Error pages on blog addresses use it too, and browsers ask for this for a font elsewhere.
      c.header('Access-Control-Allow-Origin', '*');
      c.header('Cache-Control', 'public, max-age=604800');
      return c.body(
        new Uint8Array(await readFile(new URL(`../dist/assets/fonts/${font}`, import.meta.url))),
      );
    });
  }
  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));
  const internalAuthPost = async (c: AppContext, path: string, body: Record<string, unknown>) => {
    const headers = new Headers({ 'content-type': 'application/json', origin: config.appOrigin });
    const cookie = c.req.header('cookie');
    if (cookie) headers.set('cookie', cookie);
    return auth.handler(
      new Request(new URL(`/api/auth${path}`, config.appOrigin), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
    );
  };
  const copyCookies = (c: AppContext, response: Response) => {
    for (const cookie of response.headers.getSetCookie())
      c.header('Set-Cookie', cookie, { append: true });
  };

  const analyticsDocument = (c: AppContext): AnalyticsDocumentConfig | undefined => {
    if (!config.googleAnalyticsMeasurementId) return undefined;
    const nonce = randomBytes(18).toString('base64');
    c.set('analyticsNonce', nonce);
    return { measurementId: config.googleAnalyticsMeasurementId, nonce };
  };
  const returnTo = (value: string | undefined) =>
    value === '/account/agents' ||
    /^\/agent\/authorize\?code=[A-F0-9]{10}$/u.test(value ?? '') ||
    /^\/@[A-Za-z0-9_.~%-]{1,300}\/edit$/u.test(value ?? '')
      ? (value ?? '/dashboard')
      : '/dashboard';
  const resendState = (value: string | undefined) =>
    value === 'sent' || value === 'wait' ? value : undefined;
  app.get('/auth/login', async (c) =>
    (await readSession(c, auth, config))
      ? c.redirect(returnTo(c.req.query('returnTo')))
      : c.html(
          loginPage(
            {
              returnTo: returnTo(c.req.query('returnTo')),
              deleted: c.req.query('deleted') === '1',
              github: Boolean(config.githubClientId),
              google: Boolean(config.googleClientId),
              sent: c.req.query('sent') === '1',
              again: resendState(c.req.query('again')),
              email: getCookie(c, SENT_TO_COOKIE),
            },
            analyticsDocument(c),
          ),
        ),
  );
  app.post('/auth/magic-link', async (c) => {
    assertMutationOrigin(c, config);
    const body = await c.req.parseBody().catch(() => ({}));
    const parsed = emailInput.safeParse(formValue(body, 'email')?.trim().toLowerCase());
    const callbackURL = returnTo(formValue(body, 'returnTo'));
    if (!parsed.success)
      return c.html(
        loginPage(
          {
            returnTo: callbackURL,
            github: Boolean(config.githubClientId),
            google: Boolean(config.googleClientId),
            message: 'Enter a valid email address.',
          },
          analyticsDocument(c),
        ),
        400,
      );
    const response = await internalAuthPost(c, '/sign-in/magic-link', {
      email: parsed.data,
      name: parsed.data.split('@')[0],
      callbackURL,
    });
    const again = formValue(body, 'again') === '1';
    const sentPage = (state: 'sent' | 'wait' | null) => {
      const query = new URLSearchParams({ sent: '1' });
      if (state) query.set('again', state);
      if (callbackURL !== '/dashboard') query.set('returnTo', callbackURL);
      return `/auth/login?${query.toString()}`;
    };
    // Too soon for another link: the one already sent still works.
    if (response.status === 429 && again) return c.redirect(sentPage('wait'), 303);
    if (response.status === 429)
      return c.html(
        loginPage(
          {
            returnTo: callbackURL,
            github: Boolean(config.githubClientId),
            google: Boolean(config.googleClientId),
            message: 'Too many sign-in links. Try again later.',
          },
          analyticsDocument(c),
        ),
        429,
      );
    if (!response.ok)
      throw new AppError('magic_link_failed', 'Could not send a sign-in link.', 502);
    // The next page says where the link went. A cookie keeps the address out of URLs and logs.
    setCookie(c, SENT_TO_COOKIE, parsed.data, {
      httpOnly: true,
      secure: config.secureCookies,
      sameSite: 'Lax',
      path: '/auth',
      maxAge: 10 * 60,
    });
    return c.redirect(sentPage(again ? 'sent' : null), 303);
  });
  app.post('/auth/oauth/:provider', async (c) => {
    assertMutationOrigin(c, config);
    const provider = c.req.param('provider');
    if (
      (provider !== 'github' || !config.githubClientId) &&
      (provider !== 'google' || !config.googleClientId)
    )
      throw new AppError('oauth_unavailable', 'OAuth provider is unavailable.', 404);
    const response = await internalAuthPost(c, '/sign-in/social', {
      provider,
      callbackURL: returnTo(formValue(await c.req.parseBody(), 'returnTo')),
    });
    copyCookies(c, response);
    const data = (await response.json().catch(() => null)) as { url?: string } | null;
    if (!response.ok || !data?.url)
      throw new AppError('oauth_failed', 'Could not start OAuth sign-in.', 502);
    return c.redirect(data.url);
  });
  const agentApi = agentRoutes(database, options.dispatcher, config.appOrigin, config, v3);
  app.route(AGENT_API, agentApi);
  // The agent API before V3 is retired: every route tells an older CLI to update.
  app.all(`${AGENT_API_V1}/*`, (c) =>
    c.json(
      {
        error: {
          code: 'api_version_retired',
          message: `This agent API version is retired. Update the VibeLog CLI to 1.0 or later; the current API is ${new URL(AGENT_API, config.appOrigin).href}.`,
          requestId: c.get('requestId') ?? randomUUID(),
        },
      },
      410,
    ),
  );
  const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
    const session = await readSession(c, auth, config);
    if (!session)
      return c.redirect(
        `/auth/login?returnTo=${encodeURIComponent(returnTo(c.req.path + new URL(c.req.url).search))}`,
      );
    c.set('session', session);
    await next();
  };
  for (const path of [
    '/dashboard',
    '/dashboard/preview',
    '/onboarding',
    '/operations/*',
    '/actions/*',
    '/api/*',
    '/auth/logout',
    '/agent/authorize',
    '/account/agents',
    '/account/agents/*',
  ])
    app.use(path, requireSession);
  app.post('/auth/logout', async (c) => {
    const body = await c.req.parseBody();
    assertMutationOrigin(c, config);
    assertCsrfToken(formValue(body, 'csrfToken'), c.get('session').csrfToken);
    const response = await internalAuthPost(c, '/sign-out', {});
    copyCookies(c, response);
    const destination = returnTo(formValue(body, 'returnTo'));
    return c.redirect(
      destination === '/dashboard'
        ? '/auth/login'
        : `/auth/login?returnTo=${encodeURIComponent(destination)}`,
      303,
    );
  });
  // The dashboard used to live at /editor: old bookmarks and sign-in links still arrive there.
  app.get('/editor', (c) => c.redirect(`/dashboard${new URL(c.req.url).search}`, 301));
  app.get('/', async (c) =>
    (await readSession(c, auth, config))
      ? c.redirect('/dashboard')
      : c.html(landingPage(appOrigin.host, analyticsDocument(c))),
  );
  const enqueuePreview = async (preview: ProfilePreviewRecord) => {
    if (!options.previewQueue) return;
    try {
      await options.previewQueue.enqueue({
        version: 1,
        operationId: preview.id,
        traceId: randomUUID(),
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      // The next visit sends it again once the job counts as unclaimed.
      console.error(`[preview:${preview.id}] enqueue failed`, error);
    }
  };
  /** New builds cost a HackMD crawl and a worker run, so each visitor and the day are capped. */
  const allowNewPreview = async (c: AppContext) => {
    const clientKey = c.get('edgeClientKey');
    if (
      clientKey &&
      !(await database.consumeRateLimit(
        `preview-ip:${clientKey}`,
        config.previewIpHourlyLimit,
        60 * 60,
      ))
    )
      return false;
    return database.consumeRateLimit(
      'preview-global',
      config.previewGlobalDailyLimit,
      24 * 60 * 60,
    );
  };
  // The landing page's form: a HackMD name or profile URL, shown as its preview at /@name.
  app.get('/try', (c) => {
    const name = hackmdNameFromInput(c.req.query('hackmd') ?? '');
    return c.redirect(name ? `/@${encodeURIComponent(name)}` : '/', 303);
  });
  app.get('/:handle{@[^/]+}', async (c) => {
    let name: string;
    try {
      name = hackmdNameSchema.parse(decodeURIComponent(c.req.param('handle').slice(1)));
    } catch {
      throw new AppError('not_found', 'Page not found', 404);
    }
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Cache-Control', 'private, no-store');
    // Once the writer has claimed and published, their own blog is the page to show, not a
    // preview "not published by the author" in a design they never chose.
    const published = await database.getPublishedHandleByHackmd(name);
    if (published) return c.redirect(`${subdomainOrigin(config.appOrigin, published)}/`, 302);
    let preview = await previews.get(previewNameKey(name));
    let limited = false;
    const action = previewVisitAction(preview);
    if (action === 'create' || action === 'refresh') {
      if (await allowNewPreview(c)) {
        const next = preview ? await previews.refresh(preview) : await previews.create(name);
        if (next) await enqueuePreview(next);
        preview = next ?? (await previews.get(previewNameKey(name)));
      } else limited = !preview;
    } else if (action === 'redispatch' && preview && (await previews.requeue(preview)))
      await enqueuePreview(preview);
    const frameOrigin = preview ? subdomainOrigin(config.appOrigin, preview.label) : undefined;
    const ready = Boolean(preview?.draftArtifactId);
    const handleName = preview?.hackmdUsername ?? name;
    if (ready && frameOrigin) c.set('frameOrigin', frameOrigin);
    return c.html(
      profilePreviewPage(
        {
          name: handleName,
          state: ready
            ? 'ready'
            : limited
              ? 'limited'
              : preview?.state === 'failed'
                ? 'failed'
                : 'pending',
          stage: preview?.stage,
          message: preview?.errorMessage,
          frameUrl: ready && frameOrigin ? `${frameOrigin}/` : undefined,
          claimUrl: `/@${encodeURIComponent(handleName)}/edit`,
        },
        analyticsDocument(c),
      ),
      limited ? 429 : 200,
    );
  });
  /** The /@name the writer wants to claim, or a 404 for anything that is not a HackMD name. */
  const claimedName = (c: AppContext) => {
    let raw: string;
    try {
      raw = decodeURIComponent(c.req.param('handle')?.slice(1) ?? '');
    } catch {
      // A malformed percent-escape is just another name that does not exist.
      throw new AppError('not_found', 'Page not found', 404);
    }
    const parsed = hackmdNameSchema.safeParse(raw);
    if (!parsed.success) throw new AppError('not_found', 'Page not found', 404);
    return parsed.data;
  };
  const claimSession = async (c: AppContext) => {
    const session = await readSession(c, auth, config);
    if (session) c.set('session', session);
    return session;
  };
  /** Where a signed-in writer goes for /@name/edit, or the claim page state to show. */
  const claimState = async (userId: string, name: string) => {
    const blog = await database.getBlogForUser(userId);
    if (blog && previewNameKey(blog.hackmdUsername) !== previewNameKey(name))
      return { state: 'other-blog' as const, blog };
    if (blog?.hackmdVerifiedAt) return { state: 'editor' as const, blog };
    if (await database.getVerifiedBlogByHackmd(name)) return { state: 'claimed' as const, blog };
    // A blog connected before verification existed confirms its account once, then publishes.
    return { state: blog ? ('confirm' as const) : ('verify' as const), blog };
  };
  const suggestedHandle = (name: string) => {
    const handle = previewNameKey(name)
      .replaceAll(/[^a-z0-9-]+/gu, '-')
      .replaceAll(/^-+|-+$/gu, '');
    return handleInput.safeParse(handle).success && !isReservedBlogHandle(handle)
      ? handle
      : undefined;
  };
  app.get('/:handle{@[^/]+}/edit', async (c) => {
    const name = claimedName(c);
    const session = await claimSession(c);
    if (!session) return c.redirect(`/auth/login?returnTo=${encodeURIComponent(c.req.path)}`);
    c.header('Cache-Control', 'private, no-store');
    const { state, blog } = await claimState(session.user.id, name);
    if (state === 'editor') return c.redirect('/dashboard');
    const preview = await previews.get(previewNameKey(name));
    return c.html(
      claimPage(session, {
        name: preview?.hackmdUsername ?? name,
        state,
        hasBlog: Boolean(blog),
        appHost: appOrigin.host,
        handle: suggestedHandle(name),
        language: preview?.language ?? undefined,
      }),
    );
  });
  app.post('/:handle{@[^/]+}/edit', async (c) => {
    const name = claimedName(c);
    const session = await claimSession(c);
    if (!session) throw new AppError('unauthorized', 'Sign in to continue.', 401);
    const body = await mutationBody(c);
    c.header('Cache-Control', 'private, no-store');
    const { state, blog } = await claimState(session.user.id, name);
    if (state === 'editor') return c.redirect('/dashboard', 303);
    const preview = await previews.get(previewNameKey(name));
    const confirming = state === 'confirm';
    const input = z
      .object({
        hackmdToken: z.string().trim().min(8).max(512),
        // An existing blog keeps its address and language; only a new one chooses them.
        username: confirming ? z.string().optional() : handleInput,
        language: confirming ? z.string().optional() : blogLanguageSchema,
      })
      .safeParse({
        hackmdToken: formValue(body, 'hackmdToken'),
        username: formValue(body, 'username'),
        language: formValue(body, 'language'),
      });
    const view = {
      name: preview?.hackmdUsername ?? name,
      state,
      hasBlog: Boolean(blog),
      appHost: appOrigin.host,
      handle: formValue(body, 'username')?.trim()
        ? formValue(body, 'username')
        : suggestedHandle(name),
      language: formValue(body, 'language') ?? preview?.language ?? undefined,
    };
    const fail = (error: string, status: 400 | 403 | 409 | 429 | 502) =>
      c.html(claimPage(session, { ...view, error }), status);
    if (state !== 'verify' && state !== 'confirm') return c.html(claimPage(session, view), 409);
    if (!input.success || (!confirming && isReservedBlogHandle(input.data.username ?? '')))
      return fail(
        confirming
          ? 'Paste the HackMD API token.'
          : 'Paste the token and choose a blog address of 3 to 32 letters, digits or hyphens.',
        400,
      );
    if (!(await database.consumeRateLimit(`claim:${session.user.id}`, 10, 60 * 60)))
      return fail('Too many attempts. Try again in an hour.', 429);
    let identity;
    try {
      identity = await hackmdTokenIdentity(input.data.hackmdToken, {
        apiUrl: config.hackmdApiUrl,
      });
    } catch (error) {
      if (error instanceof HackmdTokenError)
        return fail(error.message, error.reason === 'invalid' ? 403 : 502);
      throw error;
    }
    // The name is yours if it is your account, or a team you own. A team member who is not the
    // owner can't claim it: a claim is exclusive, so the first member would lock out the rest.
    const key = previewNameKey(name);
    const team = identity.teams.find((item) => previewNameKey(item.path) === key);
    const owner =
      previewNameKey(identity.userPath) === key
        ? identity.userPath
        : team?.owned
          ? team.path
          : undefined;
    if (!owner)
      return fail(
        team
          ? `@${identity.userPath} is a member of the @${team.path} team but not its owner. Use a token from the team owner.`
          : `This token belongs to @${identity.userPath}, not @${name}. Use a token from @${name}, or from the owner of the @${name} team.`,
        403,
      );
    if (confirming && blog) {
      try {
        await database.verifyBlogHackmd(session.user.id, blog.id, owner);
      } catch (error) {
        if (error instanceof HackmdAlreadyClaimedError)
          return c.html(claimPage(session, { ...view, state: 'claimed' }), 409);
        throw error;
      }
      return c.redirect('/dashboard', 303);
    }
    try {
      const { operation } = await database.createBlog(
        session.user.id,
        input.data.username ?? '',
        owner,
        input.data.language ?? 'en',
        // Proven by the token above: the blog starts verified.
        true,
      );
      return await dispatchAndRedirect(c, operation);
    } catch (error) {
      if (error instanceof BlogAddressTakenError)
        return fail('That blog address is taken. Choose another one.', 409);
      if (error instanceof HackmdAlreadyClaimedError)
        return c.html(claimPage(session, { ...view, state: 'claimed' }), 409);
      if (error instanceof BlogAlreadyExistsError)
        return c.html(claimPage(session, { ...view, state: 'other-blog' }), 409);
      throw error;
    }
  });
  const agentRepository = new AgentRepository(database);
  app.get('/agent-setup/prompt.md', (c) => {
    if (!config.agentCliVersion)
      throw new AppError('not_found', 'Agent onboarding is not enabled yet.', 404);
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    return c.body(agentInstructions(config.appOrigin, config.agentCliVersion));
  });
  // Agent discovery documents (llms.txt, RFC 9727, OpenAPI, agent skills) describe only what this
  // app serves. They are public and change only with a deploy or a new CLI version.
  const discoveryCache = 'public, max-age=3600';
  app.get('/llms.txt', (c) => {
    c.header('Content-Type', 'text/plain; charset=utf-8');
    c.header('Cache-Control', discoveryCache);
    return c.body(llmsTxt(config.appOrigin, config.agentCliVersion));
  });
  app.get('/.well-known/api-catalog', (c) => {
    c.header('Content-Type', `application/linkset+json; profile="${API_CATALOG_PROFILE}"`);
    c.header('Link', '</.well-known/api-catalog>; rel="api-catalog"');
    c.header('Cache-Control', discoveryCache);
    return c.body(JSON.stringify(apiCatalog(config.appOrigin, config.agentCliVersion)));
  });
  let openApiDocument: string | undefined;
  app.get('/openapi.json', (c) => {
    openApiDocument ??= JSON.stringify(
      agentApi.getOpenAPI31Document({
        openapi: '3.1.0',
        info: {
          title: 'VibeLog Agent API',
          version: 'v2',
          license: {
            name: 'MIT',
            url: 'https://github.com/EastSun5566/vibelog/blob/main/LICENSE',
          },
          description:
            'Prepare a private VibeLog draft from public HackMD notes, and publish it only with browser-approved permission and an explicit request from the writer.',
        },
        servers: [{ url: new URL(AGENT_API, config.appOrigin).href }],
        externalDocs: { url: new URL('/guide', config.appOrigin).href },
      }),
    );
    c.header('Content-Type', 'application/json; charset=utf-8');
    c.header('Cache-Control', discoveryCache);
    return c.body(openApiDocument);
  });
  const requireAgentCli = () => {
    if (!config.agentCliVersion)
      throw new AppError('not_found', 'Agent onboarding is not enabled yet.', 404);
    return config.agentCliVersion;
  };
  app.get('/.well-known/agent-skills/index.json', (c) => {
    const index = agentSkillsIndex(config.appOrigin, requireAgentCli());
    c.header('Cache-Control', discoveryCache);
    return c.json(index);
  });
  app.get('/.well-known/agent-skills/:name/SKILL.md', (c) => {
    const skill = agentSkill(config.appOrigin, requireAgentCli());
    if (c.req.param('name') !== skill.name)
      throw new AppError('not_found', 'Agent skill not found.', 404);
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header('Cache-Control', discoveryCache);
    return c.body(skill.markdown);
  });
  app.get('/agent/authorize', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const session = c.get('session');
    return c.html(
      authorizationPage(
        session,
        await agentRepository.authorization(session.user.id, c.req.query('code') ?? ''),
      ),
    );
  });
  app.post('/agent/authorize', async (c) => {
    const body = await mutationBody(c);
    const input = z
      .object({ code: z.string().regex(/^[A-F0-9]{10}$/u), decision: z.enum(['approve', 'deny']) })
      .safeParse({ code: formValue(body, 'code'), decision: formValue(body, 'decision') });
    if (!input.success)
      throw new AppError('invalid_pairing', 'Check the authorization code and decision.', 400);
    await agentRepository.approve(
      c.get('session').user.id,
      input.data.code,
      input.data.decision === 'approve',
    );
    return c.redirect(`/agent/authorize?code=${input.data.code}`, 303);
  });
  app.get('/account/agents', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.html(
      grantsPage(
        c.get('session'),
        await agentRepository.grants(c.get('session').user.id),
        config.agentCliVersion
          ? onboardingPrompt(config.appOrigin, config.agentCliVersion)
          : undefined,
        deletionError(c.req.query('deleteError')),
      ),
    );
  });
  app.post('/account/agents/revoke', async (c) => {
    const body = await mutationBody(c);
    const id = z.uuid().safeParse(formValue(body, 'id'));
    if (!id.success) throw new AppError('invalid_grant', 'Select a valid authorization.', 400);
    await agentRepository.revoke(c.get('session').user.id, id.data);
    return c.redirect('/account/agents', 303);
  });
  app.get('/guide', async (c) => {
    const session = (await readSession(c, auth, config)) ?? undefined;
    return c.html(
      guidePage(
        appOrigin.host,
        session,
        session ? undefined : analyticsDocument(c),
        config.agentCliVersion
          ? onboardingPrompt(config.appOrigin, config.agentCliVersion)
          : undefined,
      ),
    );
  });
  function deletionError(value: string | undefined): DeletionError | undefined {
    return value === 'busy' || value === 'cleanup' || value === 'confirmation' ? value : undefined;
  }
  app.get('/onboarding', async (c) => {
    const blog = await database.getBlogForUser(c.get('session').user.id);
    if (blog?.state === 'deleting' || blog?.sourceArtifactId) return c.redirect('/dashboard');
    // New blogs start by proving the HackMD account at /@name/edit.
    const claim = hackmdNameSchema.safeParse(c.req.query('hackmd')?.trim().replace(/^@/u, ''));
    if (!blog && claim.success) return c.redirect(`/@${encodeURIComponent(claim.data)}/edit`);
    // The blog is being built: the page that follows it says so, and goes on by itself.
    const operation = blog ? await database.getActiveOperation(blog.id, blog.userId) : null;
    if (operation) return c.redirect(`/operations/${operation.id}`);
    return c.html(
      onboardingPage(c.get('session'), blog, appOrigin, {
        deleted: c.req.query('deleted') === '1',
        deletionError: deletionError(c.req.query('deleteError')),
      }),
    );
  });

  async function ownedBlog(c: AppContext): Promise<BlogRecord> {
    const blog = await database.getBlogForUser(c.get('session').user.id);
    if (!blog) throw new AppError('blog_not_found', 'Connect HackMD first.', 404);
    if (blog.state === 'deleting')
      throw new AppError('deletion_in_progress', 'Finish deleting the existing blog first.', 409);
    return blog;
  }
  function redirectOrJson(c: AppContext, operationId: string, successUrl = '/dashboard') {
    const operationUrl = `/operations/${operationId}`;
    return c.req.header('accept')?.includes('application/json')
      ? c.json({ operationUrl, pollUrl: `/api/operations/${operationId}`, successUrl }, 202)
      : c.redirect(operationUrl, 303);
  }
  async function mutationBody(c: AppContext) {
    assertMutationOrigin(c, config);
    const body = await c.req.parseBody();
    assertCsrfToken(formValue(body, 'csrfToken'), c.get('session').csrfToken);
    return body;
  }
  async function dispatchNow(operation: OperationRecord) {
    await options.dispatcher.dispatch().catch((error: unknown) => {
      console.error(
        `[operation:${operation.id}] immediate dispatch failed; outbox will retry`,
        error,
      );
    });
  }
  async function dispatchAndRedirect(
    c: AppContext,
    operation: OperationRecord,
    successUrl = '/dashboard',
  ) {
    await dispatchNow(operation);
    return redirectOrJson(c, operation.id, successUrl);
  }
  async function enqueue(
    c: AppContext,
    type: Extract<OperationType, 'sync'>,
    payload: Record<string, unknown> = {},
  ) {
    const blog = await ownedBlog(c);
    const previewPath = typeof payload.previewPath === 'string' ? payload.previewPath : '/';
    try {
      const operation = await database.createSyncOperation(blog.userId, blog.id, payload);
      return await dispatchAndRedirect(c, operation, editorUrlWithPreviewPath(previewPath));
    } catch (error) {
      if (error instanceof BlogConnectionConflictError)
        throw new AppError(
          error.code === 'draft_not_ready' ? 'preview_not_ready' : error.code,
          error.message,
          409,
        );
      const known: Record<string, [string, string, number]> = {
        'Nothing to update': ['nothing_to_update', 'The blog details are unchanged.', 409],
        'Nothing to update article selection': [
          'nothing_to_update',
          'The article selection is unchanged.',
          409,
        ],
        'No articles selected': ['no_articles_selected', 'Select at least one article.', 400],
        'Unknown article selection': [
          'invalid_article_selection',
          'The article selection is stale. Refresh and try again.',
          409,
        ],
        'Article selection unavailable': [
          'article_selection_unavailable',
          'Finish the first content sync.',
          409,
        ],
      };
      if (error instanceof Error) {
        const knownError = known[error.message];
        if (knownError) {
          const [code, message, status] = knownError;
          throw new AppError(code, message, status === 400 ? 400 : 409);
        }
      }
      if (
        error instanceof Error &&
        (error.message.includes('unique') || error.message.includes('active operation'))
      )
        throw new AppError('operation_in_progress', 'Another operation is already running.', 409);
      throw error;
    }
  }
  app.post('/actions/blog/connect', async (c) => {
    const body = await mutationBody(c);
    const input = z
      .object({
        username: handleInput,
        hackmdUsername: hackmdInput.shape.hackmdUsername,
        language: blogLanguageSchema,
      })
      .safeParse({
        username: formValue(body, 'username'),
        hackmdUsername: formValue(body, 'hackmdUsername'),
        language: formValue(body, 'language'),
      });
    if (!input.success || isReservedBlogHandle(input.data.username))
      throw new AppError(
        'invalid_blog_source',
        'Check the blog handle, HackMD username, and language.',
        400,
      );
    const session = c.get('session');
    const blog = await database.getBlogForUser(session.user.id);
    // A new blog is created only by proving the HackMD account at /@name/edit.
    if (!blog)
      throw new AppError(
        'claim_required',
        `Confirm the HackMD account at /@${input.data.hackmdUsername}/edit first.`,
        409,
      );
    if (blog.sourceArtifactId)
      throw new AppError(
        'source_locked',
        'The HackMD source cannot change after the first successful sync.',
        409,
      );
    let operation: OperationRecord;
    try {
      operation = await database.retryInitialSync(session.user.id, {
        ...input.data,
        stateVersion: formValue(body, 'stateVersion'),
      });
    } catch (error) {
      if (error instanceof BlogConnectionConflictError)
        throw new AppError(error.code, error.message, 409);
      if (error instanceof BlogAddressTakenError)
        throw new AppError(
          'blog_address_taken',
          'That blog address is already taken. Choose another one.',
          409,
        );
      throw error;
    }
    return dispatchAndRedirect(c, operation);
  });
  app.post('/actions/blog/sync', async (c) => {
    const body = await mutationBody(c);
    return enqueue(c, 'sync', {
      intent: 'content',
      previewPath: safePreviewPath(formValue(body, 'previewPath'), config.previewOrigin),
    });
  });
  /**
   * The dashboard's own look at HackMD, when it opens or comes back into view: one request for the
   * list of notes, and a sync only when the list is not the one last imported.
   */
  app.post('/actions/blog/check', async (c) => {
    await mutationBody(c);
    const blog = await ownedBlog(c);
    if (
      !blog.sourceArtifactId ||
      blog.lastError ||
      (await database.getActiveOperation(blog.id, blog.userId)) ||
      !(await database.consumeRateLimit(`hackmd-check:${blog.id}`, 1, HACKMD_CHECK_SECONDS))
    )
      return c.json({ status: 'skipped' });
    let current: string;
    try {
      current = await new HackMdSource(blog.hackmdUsername, {
        baseUrl: config.hackmdBaseUrl,
      }).currentList(AbortSignal.timeout(HACKMD_CHECK_TIMEOUT_MS));
    } catch (error) {
      console.warn(
        `HackMD check failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return c.json({ status: 'unavailable' });
    }
    if (current === (await readNoteList(options.artifactStore, blog.sourceArtifactId)))
      return c.json({ status: 'unchanged' });
    return enqueue(c, 'sync', { intent: 'content' });
  });
  app.post('/actions/blog/identity', async (c) => {
    const body = await mutationBody(c);
    const input = blogIdentitySchema.safeParse({
      title: formValue(body, 'title'),
      description: formValue(body, 'description') ?? '',
      language: formValue(body, 'language'),
    });
    if (!input.success) throw new AppError('invalid_blog_identity', 'Check the blog details.', 400);
    return enqueue(c, 'sync', {
      intent: 'identity',
      site: input.data,
      previewPath: safePreviewPath(formValue(body, 'previewPath'), config.previewOrigin),
    });
  });
  app.post('/actions/blog/selection', async (c) => {
    const body = await mutationBody(c);
    const blog = await ownedBlog(c);
    if (!blog.contentManifest?.length)
      throw new AppError('article_selection_unavailable', 'Finish the first content sync.', 409);
    const included = new Set(
      Object.entries(body)
        .filter(([name, value]) => name.startsWith('article:') && value === 'included')
        .map(([name]) => name.slice(8)),
    );
    // Articles that came in after the page was opened were not on it, so they stay as they are.
    const listed = formValue(body, 'listed')?.split(',');
    const excludedSlugs = blog.contentManifest
      .filter((post) =>
        listed && !listed.includes(post.slug) ? !post.included : !included.has(post.slug),
      )
      .map((post) => post.slug);
    return enqueue(c, 'sync', {
      intent: 'selection',
      excludedSlugs,
      previewPath: safePreviewPath(formValue(body, 'previewPath'), config.previewOrigin),
    });
  });
  /** Publishing, including restoring an old release, needs a proven HackMD owner. */
  function assertVerifiedOwner(blog: BlogRecord) {
    if (!blog.hackmdVerifiedAt)
      throw new AppError(
        'hackmd_verification_required',
        `Confirm your HackMD account at /@${blog.hackmdUsername}/edit before publishing.`,
        403,
      );
  }
  /** Queues the draft's publication, from the dashboard and from the Studio. */
  async function startPublish(
    blog: BlogRecord,
    expectedLiveId: string | null,
  ): Promise<OperationRecord> {
    assertVerifiedOwner(blog);
    let operation: OperationRecord | null;
    try {
      operation = await database.createV3PublishOperation(blog.userId, blog.id, {
        expectedLiveId,
      });
    } catch (error) {
      if (error instanceof BlogConnectionConflictError) {
        const [code, message] = (
          {
            draft_not_ready: ['preview_not_ready', 'Open the Studio once before publishing.'],
            state_changed: [
              'state_changed',
              'Another release went live meanwhile. Refresh and try again.',
            ],
            operation_in_progress: [
              'operation_in_progress',
              'VibeLog is still working on your blog. Try again in a moment.',
            ],
          } as Record<string, [string, string]>
        )[error.code] ?? [error.code, error.message];
        throw new AppError(code, message, 409);
      }
      throw error;
    }
    if (!operation)
      throw new AppError('nothing_to_publish', 'The live site already shows this draft.', 409);
    return operation;
  }
  app.post('/actions/publish', async (c) => {
    const body = await mutationBody(c);
    const blog = await ownedBlog(c);
    const expected = formValue(body, 'expectedLiveId') ?? '';
    const operation = await startPublish(blog, expected === '' ? null : uuidInput.parse(expected));
    return dispatchAndRedirect(c, operation);
  });
  app.post('/actions/releases/:id/activate', async (c) => {
    const body = await mutationBody(c);
    const blog = await ownedBlog(c);
    assertVerifiedOwner(blog);
    const release = await database.getRelease(uuidInput.parse(c.req.param('id')), blog.id);
    if (!release || !(await database.getArtifact(release.artifactId))?.readyAt)
      throw new AppError('release_unavailable', 'This release artifact is unavailable.', 409);
    // The page sends the release it showed as live; a newer one live meanwhile wins.
    const expected = formValue(body, 'expectedLiveId') ?? '';
    const expectedLiveId = expected === '' ? null : uuidInput.parse(expected);
    try {
      await database.activateExistingRelease(release.id, blog.id, expectedLiveId);
    } catch (error) {
      if (error instanceof BlogConnectionConflictError)
        throw new AppError(
          error.code,
          error.code === 'state_changed'
            ? 'Another release went live meanwhile. Refresh and try again.'
            : error.message,
          409,
        );
      throw error;
    }
    return c.redirect(
      editorUrlWithPreviewPath(
        safePreviewPath(formValue(body, 'previewPath'), config.previewOrigin),
      ),
      303,
    );
  });
  app.get('/api/export', async (c) => {
    const blog = await ownedBlog(c);
    const release = await database.getActiveRelease(blog.id);
    if (!release)
      throw new AppError('export_unavailable', 'Publish a release before exporting.', 409);
    try {
      const body = await createArtifactZip(options.artifactStore, release.artifactId);
      c.header('Content-Type', 'application/zip');
      c.header('Content-Disposition', `attachment; filename="${blog.username}-vibelog.zip"`);
      c.header('Cache-Control', 'private, no-store');
      return c.body(body);
    } catch (error) {
      console.error(`[export:${c.get('requestId')}] archive setup failed`, error);
      throw new AppError('export_failed', 'The live site could not be exported. Try again.', 502);
    }
  });
  async function runDeletion(c: AppContext, kind: 'account' | 'blog') {
    const body = await mutationBody(c);
    const session = c.get('session');
    const blog = await database.getBlogForUser(session.user.id);
    const confirmation = deletionConfirmationInput.safeParse(formValue(body, 'confirmation'));
    const expected =
      kind === 'account'
        ? session.user.email
        : blog
          ? `${blog.username}.${config.appHostname}`
          : '';
    // Without a blog the form is on the account page; a blog's is on the dashboard too.
    const recoveryPath = blog ? '/dashboard' : '/account/agents';
    if (!confirmation.success || confirmation.data.toLowerCase() !== expected.toLowerCase())
      return c.redirect(`${recoveryPath}?deleteError=confirmation`, 303);
    if (kind === 'blog' && !blog) return c.redirect('/onboarding', 303);

    let plan;
    try {
      plan = await database.beginBlogDeletion(session.user.id);
    } catch (error) {
      if (error instanceof Error && error.message.includes('active operation'))
        return c.redirect(`${recoveryPath}?deleteError=busy`, 303);
      throw error;
    }

    try {
      for (const artifact of plan?.artifacts ?? []) {
        await options.artifactStore.deleteArtifact(artifact.id);
        await database.deleteArtifactRecord(artifact.id);
      }
      if (kind === 'account') {
        const key = emailRateLimitKey(config.betterAuthSecret, session.user.email);
        await database.finishAccountDeletion(session.user.id, plan?.blogId ?? null, [
          `magic:minute:${key}`,
          `magic:hour:${key}`,
        ]);
        setCookie(c, 'vibelog.session_token', '', {
          httpOnly: true,
          secure: config.secureCookies,
          sameSite: 'Lax',
          path: '/',
          maxAge: 0,
        });
        return c.redirect('/auth/login?deleted=1', 303);
      }
      if (!plan) return c.redirect('/onboarding', 303);
      await database.finishBlogDeletion(session.user.id, plan.blogId);
      return c.redirect('/onboarding?deleted=1', 303);
    } catch (error) {
      if (plan)
        await database.noteBlogDeletionFailure(session.user.id, plan.blogId).catch(() => undefined);
      console.error(
        `[deletion:${c.get('requestId')}] cleanup failed`,
        error instanceof Error ? error.message : 'unknown error',
      );
      return c.redirect(`${plan ? '/dashboard' : '/account/agents'}?deleteError=cleanup`, 303);
    }
  }
  app.post('/actions/blog/delete', (c) => runDeletion(c, 'blog'));
  app.post('/actions/account/delete', (c) => runDeletion(c, 'account'));
  app.get('/dashboard', async (c) => {
    const blog = await database.getBlogForUser(c.get('session').user.id);
    if (!blog) return c.redirect('/onboarding');
    if (blog.state === 'deleting')
      return c.html(
        deletionPage(
          c.get('session'),
          blog,
          config.appHostname,
          deletionError(c.req.query('deleteError')) ?? 'cleanup',
        ),
      );
    if (!blog.sourceArtifactId) return c.redirect('/onboarding');
    // A blog synced before V3 gets its content snapshot and default design here, once.
    await v3.prepare(blog);
    const [draft, published, releases, operation] = await Promise.all([
      database.getV3Draft(blog.id),
      database.getActiveRelease(blog.id),
      database.listReleases(blog.id),
      database.getActiveOperation(blog.id, blog.userId),
    ]);
    return c.html(
      dashboardPage({
        session: c.get('session'),
        blog,
        draft,
        published,
        releases,
        publicUrl: siteUrl(config, blog.username),
        appOrigin,
        operation,
        deletionError: deletionError(c.req.query('deleteError')),
        agentPrompt: config.agentCliVersion
          ? onboardingPrompt(config.appOrigin, config.agentCliVersion)
          : undefined,
      }),
    );
  });
  // The dashboard's picture of the draft: a frame that ends up on the preview origin. Its own
  // address, so the dashboard itself does not wait for the design or open a session.
  const draftPreview = createDraftPreviews(v3.preview);
  app.get('/dashboard/preview', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const blog = await database.getBlogForUser(c.get('session').user.id);
    if (!blog?.sourceArtifactId || blog.state === 'deleting') return c.body(null, 204);
    await v3.prepare(blog);
    const draft = await database.getV3Draft(blog.id);
    const path = draft ? await draftPreview(blog, draft) : null;
    return path ? c.redirect(new URL(path, config.previewOrigin).href) : c.body(null, 204);
  });
  // The Studio, on the app origin under /studio/. It answers to the writer's session and only
  // edits their own blog; its writes are checked for this origin and JSON by the Studio itself.
  const studioUsers = new WeakMap<Request, StudioUser>();
  const studio = createStudioApp({
    service: v3.preview,
    studioOrigin: config.appOrigin,
    previewOrigin: config.previewOrigin,
    clientDir: STUDIO_CLIENT_DIR,
    generations: {
      service: withDailyGenerationLimits(v3.generations, database, {
        user: config.aiUserDailyLimit,
        global: config.aiGlobalDailyLimit,
      }),
      store: v3.generationStore,
    },
    homeUrl: '/dashboard',
    publishing: {
      async read(userId, blogId) {
        const blog = await database.getBlogForUser(userId);
        if (blog?.id !== blogId) return null;
        const [draft, live] = await Promise.all([
          database.getV3Draft(blogId),
          database.getActiveRelease(blogId),
        ]);
        const articlesChanged = live?.contentSnapshotId !== (draft?.contentSnapshotId ?? null);
        return {
          address: `${blog.username}.${appOrigin.host}`,
          url: siteUrl(config, blog.username),
          liveId: live?.id ?? null,
          articles: blog.contentManifest?.filter((post) => post.included).length ?? 0,
          articlesChanged,
          upToDate:
            live !== null &&
            !articlesChanged &&
            live.designRevisionV3Id === (draft?.designRevisionId ?? null),
          verifyUrl: blog.hackmdVerifiedAt
            ? null
            : `/@${encodeURIComponent(blog.hackmdUsername)}/edit`,
        };
      },
      async start(userId, blogId, expectedLiveId) {
        const blog = await database.getBlogForUser(userId);
        if (blog?.id !== blogId) return { error: 'Not your blog', code: 'blog_not_found' };
        try {
          const operation = await startPublish(blog, expectedLiveId);
          await dispatchNow(operation);
          return { operationId: operation.id };
        } catch (error) {
          if (error instanceof AppError) return { error: error.message, code: error.code };
          throw error;
        }
      },
      async status(userId, operationId) {
        const operation = await database.getOperation(operationId, userId);
        return operation?.type === 'publish'
          ? { status: operation.status, message: operationMessage(operation) }
          : null;
      },
    },
    blogDna: async (blogId) => {
      const blog = await database.getBlog(blogId);
      return blog?.contentProfile
        ? blogDna({ profile: blog.contentProfile, language: blog.language })
        : null;
    },
    authenticate: (request) => Promise.resolve(studioUsers.get(request) ?? null),
  });
  app.use(
    '/studio/api/*',
    bodyLimit({
      maxSize: 2 * 1024 * 1024,
      onError: (c) => c.json({ error: 'Request body exceeds 2 MiB' }, 413),
    }),
  );
  app.get('/studio', (c) => c.redirect('/studio/', 308));
  app.all('/studio/*', async (c) => {
    const url = new URL(c.req.url);
    const path = url.pathname.slice('/studio'.length) || '/';
    // The Node adapter's lightweight request cannot be another request's init: copy its parts.
    const raw = c.req.raw;
    const request = new Request(new URL(`${path}${url.search}`, url), {
      method: raw.method,
      headers: raw.headers,
      body: raw.method === 'GET' || raw.method === 'HEAD' ? undefined : raw.body,
      signal: raw.signal,
      duplex: 'half',
    } as RequestInit);
    if (!path.startsWith('/assets/')) {
      const session = await readSession(c, auth, config);
      if (!session && path === '/' && c.req.method === 'GET')
        return c.redirect('/auth/login?returnTo=%2Fdashboard');
      const blog = session ? await database.getBlogForUser(session.user.id) : null;
      const ready = blog?.state !== 'deleting' && Boolean(blog?.sourceArtifactId);
      if (session && blog && ready) {
        // Opening the Studio or a session needs content and a draft design.
        if (path === '/' || (path === '/api/sessions' && c.req.method === 'POST'))
          await v3.prepare(blog);
        studioUsers.set(request, { userId: session.user.id, blogIds: [blog.id] });
      } else if (session && path === '/' && c.req.method === 'GET') return c.redirect('/dashboard');
    }
    const response = await studio.fetch(request);
    // Session refreshes read above travel with the Studio's answer.
    for (const cookie of c.res.headers.getSetCookie())
      response.headers.append('Set-Cookie', cookie);
    return response;
  });
  app.get('/operations/:id', async (c) => {
    const operation = await database.getOperation(
      uuidInput.parse(c.req.param('id')),
      c.get('session').user.id,
    );
    if (!operation) throw new AppError('operation_not_found', 'Operation not found.', 404);
    const blog = await database.getBlog(operation.blogId);
    const previewPath = safePreviewPath(operation.payload.previewPath, config.previewOrigin);
    return c.html(
      operationPage(c.get('session'), operation, {
        building:
          operation.type === 'sync' &&
          syncOperationIntent(operation.payload) === 'content' &&
          !(await database.getActiveRelease(operation.blogId)),
        backUrl: blog?.sourceArtifactId ? '/dashboard' : '/onboarding',
        successUrl: editorUrlWithPreviewPath(previewPath),
      }),
    );
  });
  app.get('/api/session', (c) =>
    c.json({ user: c.get('session').user, csrfToken: c.get('session').csrfToken }),
  );
  app.get('/api/operations/:id', async (c) => {
    const operation = await database.getOperation(
      uuidInput.parse(c.req.param('id')),
      c.get('session').user.id,
    );
    if (!operation) throw new AppError('operation_not_found', 'Operation not found.', 404);
    return c.json({
      status: operation.status,
      message: operationMessage(operation),
      progress: operationProgress(operation),
    });
  });
  return { app, auth, database, config };
}

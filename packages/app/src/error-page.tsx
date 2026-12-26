import type { Context } from 'hono';
import type { AppVariables } from './auth.js';
import { AppError } from './http.js';

interface Problem {
  title: string;
  text: string;
  link: { path: string; label: string };
}

/** People get a page; the API, scripts and pictures keep JSON. */
export function wantsPage(c: Context): boolean {
  return !c.req.path.startsWith('/api/') && (c.req.header('accept') ?? '').includes('text/html');
}

function problemOf(error: unknown, blogHost: boolean): Problem {
  const home = { path: '/', label: 'Go to VibeLog' };
  if (!(error instanceof AppError))
    return {
      title: 'Something went wrong',
      text: 'This is our fault, not yours. Try again in a moment.',
      link: home,
    };
  if (blogHost && error.code === 'site_not_found')
    return {
      title: 'There is no blog here yet',
      text: 'If this is your blog, publish it from your dashboard and it shows up here.',
      link: { path: '/dashboard', label: 'Go to your dashboard' },
    };
  if (error.status === 404 && ['not_found', 'site_not_found', 'unknown_host'].includes(error.code))
    return {
      title: 'Page not found',
      text: 'The address may have a typo, or the page is gone.',
      link: home,
    };
  return { title: 'That did not work', text: error.message, link: home };
}

/**
 * An error as a page. It is also shown on blog addresses, so its style and its links name the
 * application's origin.
 */
export function errorPage(
  c: Context<{ Variables: AppVariables }>,
  error: unknown,
  options: { appOrigin: string; blogHost: boolean; frameAncestors?: string },
) {
  const { appOrigin } = options;
  const problem = problemOf(error, options.blogHost);
  const unexpected = !(error instanceof AppError);
  const requestId = String(c.get('requestId'));
  if (unexpected) console.error(`[${requestId}]`, error);
  else for (const [name, value] of Object.entries(error.headers ?? {})) c.header(name, value);
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex');
  // The application's own pages get their policy from its middleware.
  c.header(
    'Content-Security-Policy',
    `default-src 'none'; style-src ${appOrigin}; img-src ${appOrigin}; font-src ${appOrigin}; base-uri 'none'; form-action 'none'; frame-ancestors ${options.frameAncestors ?? "'none'"}`,
  );
  return c.html(
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{problem.title}</title>
        <link rel="icon" type="image/svg+xml" href={`${appOrigin}/assets/logo.svg`} />
        <link rel="stylesheet" href={`${appOrigin}/assets/app.css`} />
      </head>
      <body>
        <main class="error-page">
          <h1>{problem.title}</h1>
          <p>{problem.text}</p>
          <p>
            <a class="btn" href={`${appOrigin}${problem.link.path}`}>
              {problem.link.label}
            </a>
          </p>
          {unexpected ? <small>Reference: {requestId}</small> : null}
        </main>
      </body>
    </html>,
    unexpected ? 500 : error.status,
  );
}

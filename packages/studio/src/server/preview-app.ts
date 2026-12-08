import { CONTENT_SECURITY_POLICY, type PreviewService } from '@vibelog/engine';
import { Hono } from 'hono';
import { escapeHtml } from './html.js';

export interface PreviewAppOptions {
  service: PreviewService;
  /** The Studio's origin: the only page allowed to frame previews. */
  studioOrigin: string;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/u;

/**
 * The preview origin. It serves only capability URLs, `/s/<token>/<sequence>/<site path>`, and
 * never reads or sets cookies: a separate host from the Studio, so a design's pages can never
 * reach the writer's session (ADR-009, ADR-020).
 *
 * Every response:
 * - repeats the page CSP as a header, adding `frame-ancestors <studio>` (only the Studio may
 *   frame it) and `sandbox allow-scripts` (an opaque origin even when opened directly);
 * - allows any origin to read it without credentials, because the sandboxed frame's requests
 *   come from an opaque origin (ADR-009);
 * - sends no referrer, so the token in the URL does not leak to images on other hosts.
 */
export function createPreviewApp(options: PreviewAppOptions): Hono {
  const studio = new URL(options.studioOrigin).origin;
  const policy = `${CONTENT_SECURITY_POLICY}; frame-ancestors ${studio}; sandbox allow-scripts`;
  const headers = (extra: Record<string, string>): Record<string, string> => ({
    'Content-Security-Policy': policy,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': 'no-store',
    ...extra,
  });
  const html = (status: number, body: string) =>
    new Response(body, {
      status,
      headers: headers({ 'Content-Type': 'text/html; charset=utf-8' }),
    });
  const message = (status: number, title: string, detail = '') =>
    html(
      status,
      `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${detail}</body></html>\n`,
    );

  const app = new Hono();
  app.on(['GET', 'HEAD'], '/s/:token/:sequence', (c) =>
    c.redirect(`${new URL(c.req.url).pathname}/`, 308),
  );
  app.on(['GET', 'HEAD'], '/s/:token/:sequence/*', async (c) => {
    const { token, sequence } = c.req.param();
    if (!TOKEN.test(token) || !/^\d{1,9}$/u.test(sequence)) return message(404, 'Not found');
    const prefix = `/s/${token}/${sequence}`;
    const pathname = new URL(c.req.url).pathname;
    const path = pathname.slice(prefix.length) || '/';
    const response = await options.service.resolve({
      token,
      sequence: Number(sequence),
      path,
      basePath: prefix,
    });
    switch (response.kind) {
      case 'page':
        return html(response.status, response.html);
      case 'asset':
        return new Response(
          typeof response.body === 'string' ? response.body : new Uint8Array(response.body),
          {
            headers: headers({
              'Content-Type': response.contentType,
              'Cache-Control': response.immutable
                ? 'private, max-age=86400, immutable'
                : 'no-store',
            }),
          },
        );
      case 'error':
        return message(
          500,
          'This page cannot be shown with the current design',
          `<ul>${response.diagnostics
            .map((item) => `<li>${escapeHtml(`${item.path ?? ''} ${item.message}`.trim())}</li>`)
            .join('')}</ul>`,
        );
      case 'gone':
        return message(410, 'This preview is out of date');
      case 'not-found':
        return message(404, 'Not found');
    }
  });
  app.all('*', (c) =>
    c.req.method === 'GET' || c.req.method === 'HEAD'
      ? message(404, 'Not found')
      : new Response('Method not allowed', {
          status: 405,
          headers: headers({ Allow: 'GET, HEAD' }),
        }),
  );
  return app;
}

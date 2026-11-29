interface Env {
  ORIGIN_URL: string;
  EDGE_SHARED_SECRET: string;
  ROOT_DOMAIN: string;
  MAINTENANCE_STAGE?: string;
}
function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}
function isPublicBlogRequest(request: Request, url: URL, rootDomain: string): boolean {
  if (request.method !== 'GET') return false;
  const suffix = `.${rootDomain}`;
  if (!url.hostname.endsWith(suffix)) return false;
  const label = url.hostname.slice(0, -suffix.length);
  return Boolean(label) && !label.includes('.') && label !== 'preview';
}
/** How long a public blog response is served from the edge before the origin is asked again. */
const PUBLIC_CACHE_SECONDS = 60;
/** Keeps the origin's Cache-Control on a cached copy, which itself carries the edge lifetime. */
const ORIGIN_CACHE_CONTROL = 'x-vibelog-origin-cache-control';
/** Whether a public blog response can be shared at the edge, as cacheTtlByStatus 200-299 did. */
function shareable(response: Response): boolean {
  return (
    response.status >= 200 &&
    response.status < 300 &&
    response.status !== 206 &&
    !response.headers.has('set-cookie') &&
    // A response the origin marks as personal or uncacheable is never shared, whatever its status.
    !/\b(?:private|no-store)\b/iu.test(response.headers.get('Cache-Control') ?? '')
  );
}
export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
  cache: Cache | undefined = (globalThis as { caches?: { default?: Cache } }).caches?.default,
): Promise<Response> {
  const incoming = new URL(request.url);
  const origin = new URL(env.ORIGIN_URL);
  if (
    env.MAINTENANCE_STAGE &&
    env.MAINTENANCE_STAGE !== 'normal' &&
    incoming.pathname !== '/health'
  ) {
    return new Response(
      request.method === 'HEAD' ? null : 'VibeLog is down for maintenance. Try again soon.',
      {
        status: 503,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Retry-After': '300',
        },
      },
    );
  }
  origin.pathname = incoming.pathname;
  origin.search = incoming.search;
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.EDGE_SHARED_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const clientIp = request.headers.get('cf-connecting-ip');
  // A pseudonymous per-IP key for the routes the app rate-limits by visitor: agent pairing and
  // anonymous /@name previews.
  const clientKey =
    (incoming.pathname.startsWith('/api/agent/v1/pairings') ||
      incoming.pathname.startsWith('/@')) &&
    clientIp
      ? base64url(
          await crypto.subtle.sign(
            'HMAC',
            key,
            new TextEncoder().encode(`agent-client\n${clientIp}`),
          ),
        )
      : undefined;
  const payloadV2 = [
    'vibelog-edge-v2',
    timestamp,
    request.method,
    incoming.host,
    incoming.pathname + incoming.search,
    clientKey ?? '',
  ].join('\n');
  const signatureV2 = base64url(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadV2)),
  );
  const headers = new Headers(request.headers);
  headers.delete('x-vibelog-client-key');
  if (clientKey) headers.set('x-vibelog-client-key', clientKey);
  headers.set('x-vibelog-host', incoming.host);
  headers.set('x-vibelog-timestamp', timestamp);
  headers.delete('x-vibelog-signature');
  headers.set('x-vibelog-signature-v2', signatureV2);
  const init: RequestInit = {
    method: request.method,
    headers,
    body: request.body,
    redirect: 'manual',
  };
  // Cache misses can turn HEAD into GET upstream, invalidating the signed method.
  if (request.method === 'HEAD') init.cache = 'no-store';
  if (!isPublicBlogRequest(request, incoming, env.ROOT_DOMAIN)) return fetch(origin, init);
  // Every public host shares one origin URL, and Cloudflare's own cache keys by the URL fetched:
  // its custom cf.cacheKey needs an Enterprise plan and is otherwise ignored, which served one
  // blog's pages on every other blog. The Cache API keys by the visitor's full URL, host included,
  // and the origin fetch bypasses Cloudflare's cache entirely.
  const cacheKey = new Request(incoming.toString(), { method: 'GET' });
  // A cache that fails to answer is a miss: the origin still serves the page.
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) {
    const response = new Response(cached.body, cached);
    const original = response.headers.get(ORIGIN_CACHE_CONTROL);
    response.headers.delete(ORIGIN_CACHE_CONTROL);
    if (original) response.headers.set('Cache-Control', original);
    else response.headers.delete('Cache-Control');
    return response;
  }
  const response = await fetch(origin, { ...init, cache: 'no-store' });
  if (cache && shareable(response)) {
    const copy = new Response(response.clone().body, response);
    copy.headers.set(ORIGIN_CACHE_CONTROL, response.headers.get('Cache-Control') ?? '');
    copy.headers.set('Cache-Control', `public, max-age=${String(PUBLIC_CACHE_SECONDS)}`);
    const stored = cache.put(cacheKey, copy).catch(() => undefined);
    if (ctx) ctx.waitUntil(stored);
    else await stored;
  }
  return response;
}
export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
} satisfies ExportedHandler<Env>;

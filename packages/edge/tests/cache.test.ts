import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRequest } from '../src/index.js';

const env = {
  ORIGIN_URL: 'https://origin.run.test',
  EDGE_SHARED_SECRET: 'secret',
  ROOT_DOMAIN: 'example.com',
};

afterEach(() => vi.restoreAllMocks());

async function forwarded(url: string, method = 'GET'): Promise<RequestInit> {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
  await handleRequest(new Request(url, { method }), env);
  return fetch.mock.calls[0]?.[1] ?? {};
}

/** A stand-in for caches.default: one store shared by every host, keyed by the request URL. */
function sharedCache() {
  const entries = new Map<string, Response>();
  return {
    entries,
    cache: {
      match: (request: Request) => Promise.resolve(entries.get(request.url)?.clone()),
      put: (request: Request, response: Response) => {
        entries.set(request.url, response);
        return Promise.resolve();
      },
    } as unknown as Cache,
  };
}

describe('public blog edge cache', () => {
  it('keeps each public host apart although they share one origin URL', async () => {
    const { cache, entries } = sharedCache();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) =>
      Promise.resolve(
        new Response(`blog of ${new Headers(init?.headers).get('x-vibelog-host') ?? ''}`, {
          headers: { 'Cache-Control': 'public, no-cache' },
        }),
      ),
    );
    const visit = async (url: string) =>
      (await handleRequest(new Request(url), env, undefined, cache)).text();
    expect(await visit('https://alice.example.com/')).toBe('blog of alice.example.com');
    // The regression: Bob's visit used to get Alice's cached page for up to 60 seconds.
    expect(await visit('https://bob.example.com/')).toBe('blog of bob.example.com');
    expect(await visit('https://alice.example.com/')).toBe('blog of alice.example.com');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect([...entries.keys()]).toEqual(['https://alice.example.com/', 'https://bob.example.com/']);
    // Cloudflare's own cache keys by the origin URL, so the origin fetch must bypass it.
    const init = fetch.mock.calls[0]?.[1];
    expect(init?.cache).toBe('no-store');
    expect(init?.cf).toBeUndefined();
  });

  it('serves a cached page for 60 seconds with the origin Cache-Control', async () => {
    const { cache, entries } = sharedCache();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('page', { headers: { 'Cache-Control': 'public, no-cache', ETag: '"v1"' } }),
    );
    const url = 'https://writer.example.com/blog/post/?ref=home';
    const first = await handleRequest(new Request(url), env, undefined, cache);
    expect(first.headers.get('Cache-Control')).toBe('public, no-cache');
    expect(entries.get(url)?.headers.get('Cache-Control')).toBe('public, max-age=60');
    const second = await handleRequest(new Request(url), env, undefined, cache);
    expect(await second.text()).toBe('page');
    expect(second.headers.get('Cache-Control')).toBe('public, no-cache');
    expect(second.headers.get('ETag')).toBe('"v1"');
    expect(second.headers.has('x-vibelog-origin-cache-control')).toBe(false);
  });

  it.each([
    ['a missing page', new Response('missing', { status: 404 })],
    ['a redirect', new Response(null, { status: 302, headers: { Location: '/' } })],
    ['a response setting a cookie', new Response('ok', { headers: { 'Set-Cookie': 'a=1' } })],
    ['a private response', new Response('ok', { headers: { 'Cache-Control': 'private' } })],
    ['a no-store response', new Response('ok', { headers: { 'Cache-Control': 'no-store' } })],
  ])('does not store %s', async (_name, response) => {
    const { cache, entries } = sharedCache();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await handleRequest(new Request('https://writer.example.com/'), env, undefined, cache);
    expect(entries.size).toBe(0);
  });

  it('falls back to the origin when the cache cannot answer', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('fresh'));
    const broken = {
      match: () => Promise.reject(new Error('cache unavailable')),
      put: () => Promise.reject(new Error('cache unavailable')),
    } as unknown as Cache;
    const response = await handleRequest(
      new Request('https://writer.example.com/'),
      env,
      undefined,
      broken,
    );
    expect(await response.text()).toBe('fresh');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('stores the copy after responding when the runtime allows it', async () => {
    const { cache, entries } = sharedCache();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    const pending: Promise<unknown>[] = [];
    await handleRequest(
      new Request('https://writer.example.com/'),
      env,
      {
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise);
        },
      },
      cache,
    );
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(entries.size).toBe(1);
  });

  it.each([
    ['https://example.com/', 'GET'],
    ['https://preview.example.com/', 'GET'],
    ['https://nested.writer.example.com/', 'GET'],
    ['https://writer.example.com/', 'POST'],
  ])('bypasses cache for %s %s', async (url, method) => {
    const { cache, entries } = sharedCache();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    await handleRequest(new Request(url, { method }), env, undefined, cache);
    expect(fetch.mock.calls[0]?.[1]?.cf).toBeUndefined();
    expect(entries.size).toBe(0);
  });

  it.each([
    'https://writer.example.com/blog/post/',
    'https://example.com/assets/client.js',
    'https://preview.example.com/',
    'https://example.com/health',
  ])('preserves HEAD and explicitly bypasses cache for %s', async (url) => {
    const init = await forwarded(url, 'HEAD');
    expect(init.method).toBe('HEAD');
    expect(init.cache).toBe('no-store');
    expect(init.cf).toBeUndefined();
  });
});

describe('edge maintenance gate', () => {
  it.each(['draining', 'locked'])(
    'blocks every host before reaching origin in %s',
    async (stage) => {
      const fetch = vi.spyOn(globalThis, 'fetch');
      for (const url of [
        'https://example.com/',
        'https://writer.example.com/blog/',
        'https://preview.example.com/',
      ]) {
        const response = await handleRequest(new Request(url), {
          ...env,
          MAINTENANCE_STAGE: stage,
        });
        expect(response.status).toBe(503);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      }
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('leaves health reachable and HEAD responses empty', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    expect(
      (
        await handleRequest(new Request('https://example.com/health'), {
          ...env,
          MAINTENANCE_STAGE: 'locked',
        })
      ).status,
    ).toBe(200);
    expect(fetch).toHaveBeenCalledOnce();
    const response = await handleRequest(
      new Request('https://writer.example.com/', { method: 'HEAD' }),
      { ...env, MAINTENANCE_STAGE: 'locked' },
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('');
  });
});

describe('anonymous agent client identity', () => {
  it('overwrites caller identity and binds an opaque client key into the edge signature', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    const clientIp = '192.0.2.10';
    await handleRequest(
      new Request('https://example.com/api/agent/v2/pairings', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': clientIp,
          'x-vibelog-client-key': 'forged',
          'x-forwarded-for': '192.0.2.20',
          'x-vibelog-host': 'forged.example.com',
          'x-vibelog-timestamp': '0',
          'x-vibelog-signature': 'forged',
          'x-vibelog-signature-v2': 'forged',
        },
      }),
      env,
    );
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(env.EDGE_SHARED_SECRET),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const digest = async (payload: string) =>
      btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)),
          ),
        ),
      )
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '');
    const clientKey = await digest(`agent-client\n${clientIp}`);
    expect(headers.get('x-vibelog-client-key')).toBe(clientKey);
    expect(clientKey).not.toContain(clientIp);
    expect(headers.get('x-vibelog-host')).toBe('example.com');
    expect(Number(headers.get('x-vibelog-timestamp'))).toBeGreaterThan(0);
    expect(headers.has('x-vibelog-signature')).toBe(false);
    expect(headers.get('x-vibelog-signature-v2')).toBe(
      await digest(
        [
          'vibelog-edge-v2',
          headers.get('x-vibelog-timestamp') ?? '',
          'POST',
          'example.com',
          '/api/agent/v2/pairings',
          clientKey,
        ].join('\n'),
      ),
    );
    await handleRequest(
      new Request('https://example.com/api/agent/v2/pairings/token', {
        headers: { 'cf-connecting-ip': clientIp },
      }),
      env,
    );
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('x-vibelog-client-key')).toBe(
      clientKey,
    );
    // The retired v1 path gets no client key.
    await handleRequest(
      new Request('https://example.com/api/agent/v1/pairings', {
        method: 'POST',
        headers: { 'cf-connecting-ip': clientIp },
      }),
      env,
    );
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).has('x-vibelog-client-key')).toBe(false);
  });
  it('keys anonymous /@name previews by visitor but nothing else on the app host', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    const clientIp = '192.0.2.10';
    for (const path of ['/@alice', '/dashboard'])
      await handleRequest(
        new Request(`https://example.com${path}`, { headers: { 'cf-connecting-ip': clientIp } }),
        env,
      );
    const [preview, editor] = fetch.mock.calls.map((call) => new Headers(call[1]?.headers));
    expect(preview?.get('x-vibelog-client-key')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(editor?.has('x-vibelog-client-key')).toBe(false);
  });
  it('removes a forged client key when Cloudflare supplies no client address', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    await handleRequest(
      new Request('https://example.com/api/agent/v2/pairings', {
        headers: { 'x-vibelog-client-key': 'forged' },
      }),
      env,
    );
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has('x-vibelog-client-key')).toBe(false);
  });
});

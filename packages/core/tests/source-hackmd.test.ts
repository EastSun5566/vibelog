import { afterEach, describe, expect, it, vi } from 'vitest';
import { HackMdSource, HackMdSourceError } from '../src/source/hackmd.js';

interface NoteSeed {
  id: string;
  title?: string;
  content?: string | null;
  tags?: string[];
  lastchangeAt?: string;
  publishType?: string;
  publishedAt?: string;
  permalink?: string;
  shortId?: string;
}

function note(id: string, overrides: Partial<NoteSeed> = {}): NoteSeed {
  return {
    id,
    title: `Post ${id}`,
    tags: [],
    lastchangeAt: '',
    publishType: 'view',
    publishedAt: '2026-01-02T00:00:00Z',
    permalink: `post-${id}`,
    ...overrides,
  };
}

function overview(notes: NoteSeed[]): Response {
  return Response.json({ notes });
}

function fetchUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('HackMdSource', () => {
  it('can target a deterministic compatible endpoint without changing HackMD parsing', async () => {
    const fetchMock = vi.fn((input: string | URL | Request) =>
      Promise.resolve(
        fetchUrl(input).endsWith('/overview') ? overview([note('one')]) : new Response('Body'),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await new HackMdSource('writer', {
      baseUrl: 'http://fixture.test:4400/path-is-ignored',
    }).getPosts();
    expect(fetchMock.mock.calls.map(([input]) => fetchUrl(input))).toEqual([
      'http://fixture.test:4400/api/@writer/overview',
      'http://fixture.test:4400/one/download',
    ]);
  });

  it('imports only public published notes and sanitizes content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = fetchUrl(input);
        if (url.endsWith('/overview'))
          return Promise.resolve(
            overview([
              note('one', {
                title: 'Hello',
                content: 'Overview **summary**.',
                tags: ['Writing'],
                lastchangeAt: '2026-01-03T12:00:00Z',
                permalink: 'hello',
              }),
              note('draft', { title: 'Draft', publishType: 'edit', publishedAt: '' }),
            ]),
          );
        return Promise.resolve(new Response('# Hello\n<script>x</script>'));
      }),
    );
    await expect(new HackMdSource('writer').getPosts()).resolves.toEqual({
      posts: [
        {
          id: 'one',
          title: 'Hello',
          description: 'Overview **summary**.',
          slug: 'hello',
          date: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-03T12:00:00.000Z',
          tags: ['Writing'],
          content: '&lt;script>x&lt;/script>',
        },
      ],
    });
  });

  it('omits blank overview summaries so the builder can use article content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) =>
        Promise.resolve(
          fetchUrl(input).endsWith('/overview')
            ? overview([note('one', { content: '   ' }), note('two', { content: null })])
            : new Response('Article introduction.'),
        ),
      ),
    );

    const result = await new HackMdSource('writer').getPosts();

    expect(result.posts).toHaveLength(2);
    expect(result.posts.every((post) => !Object.hasOwn(post, 'description'))).toBe(true);
  });

  it.each([{ total: 2 }, { totalPages: 2 }, { page: 2, total: 1, totalPages: 1 }])(
    'rejects an incomplete overview before downloading articles: %j',
    async (meta) => {
      const fetchMock = vi.fn(() => Promise.resolve(Response.json({ notes: [note('one')], meta })));
      vi.stubGlobal('fetch', fetchMock);
      await expect(new HackMdSource('writer').getPosts()).rejects.toMatchObject({
        code: 'incomplete_overview',
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it('accepts a complete overview whose total includes unpublished notes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) =>
        Promise.resolve(
          fetchUrl(input).endsWith('/overview')
            ? Response.json({
                notes: [note('one'), note('draft', { publishType: 'edit', publishedAt: '' })],
                meta: { page: 1, total: 2, totalPages: 1 },
              })
            : new Response('Body'),
        ),
      ),
    );
    await expect(new HackMdSource('writer').getPosts()).resolves.toMatchObject({
      posts: [{ id: 'one' }],
    });
  });

  it('keeps same-day modifications, ignores earlier ones, and defaults missing tags', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) =>
        Promise.resolve(
          fetchUrl(input).endsWith('/overview')
            ? overview([
                note('same-day', { tags: undefined, lastchangeAt: '2026-01-02T18:00:00Z' }),
                note('earlier', { lastchangeAt: '2026-01-01T00:00:00Z' }),
              ])
            : new Response('body'),
        ),
      ),
    );
    const result = await new HackMdSource('writer').getPosts();
    expect(result.posts[0]).toMatchObject({
      id: 'same-day',
      tags: [],
      updatedAt: '2026-01-02T18:00:00.000Z',
    });
    expect(result.posts[1]).toMatchObject({ id: 'earlier', tags: [] });
    expect(result.posts[1]).not.toHaveProperty('updatedAt');
  });

  it('leaves out a note with an unreadable publish date and ignores an unreadable edit date', async () => {
    const fetchMock = vi.fn((input: string | URL | Request) =>
      Promise.resolve(
        fetchUrl(input).endsWith('/overview')
          ? overview([
              note('undated', { publishedAt: 'not-a-date' }),
              note('edited', { lastchangeAt: 'not-a-date' }),
            ])
          : new Response('body'),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { posts } = await new HackMdSource('writer').getPosts();
    expect(posts.map((post) => post.id)).toEqual(['edited']);
    expect(posts[0]).not.toHaveProperty('updatedAt');
    expect(fetchMock.mock.calls.some(([input]) => fetchUrl(input).includes('/undated/'))).toBe(
      false,
    );
  });

  it('reuses unchanged note bodies from the last sync and downloads the rest', async () => {
    const now = Date.parse('2026-11-29T00:00:00Z');
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = fetchUrl(input);
      if (url.endsWith('/overview'))
        return Promise.resolve(
          overview([
            note('same', { lastchangeAt: '2026-11-01T00:00:00Z' }),
            note('edited', { lastchangeAt: '2026-11-20T00:00:00Z' }),
            note('renamed', { title: 'New title', lastchangeAt: '2026-11-01T00:00:00Z' }),
            note('old', { lastchangeAt: '2026-11-01T00:00:00Z' }),
            note('new', { lastchangeAt: '2026-11-01T00:00:00Z' }),
            note('legacy', { lastchangeAt: '2026-11-01T00:00:00Z' }),
          ]),
        );
      return Promise.resolve(new Response(`Fresh ${url.split('/').at(-2) ?? ''}`));
    });
    vi.stubGlobal('fetch', fetchMock);
    const entry = (title: string, fetchedAt = '2026-11-28T00:00:00Z', version = '1:') => ({
      version: `${version}2026-11-01T00:00:00Z`,
      title,
      content: 'Cached',
      fetchedAt,
    });
    const source = new HackMdSource('writer', {
      now: () => now,
      cache: {
        same: entry('Post same'),
        edited: entry('Post edited'),
        renamed: entry('Post renamed'),
        // Older than seven days: downloaded again even though the edit time matches.
        old: entry('Post old', '2026-11-01T00:00:00Z'),
        // Processed by an older version of the import code: downloaded again.
        legacy: entry('Post legacy', undefined, '0:'),
      },
    });
    const { posts } = await source.getPosts();
    expect(Object.fromEntries(posts.map((post) => [post.id, post.content]))).toEqual({
      same: 'Cached',
      edited: 'Fresh edited',
      renamed: 'Fresh renamed',
      old: 'Fresh old',
      new: 'Fresh new',
      legacy: 'Fresh legacy',
    });
    const downloads = fetchMock.mock.calls
      .map(([input]) => fetchUrl(input))
      .filter((url) => url.endsWith('/download'));
    expect(downloads.some((url) => url.includes('/same/'))).toBe(false);
    expect(downloads).toHaveLength(5);
    // The next sync gets every body, keeping the original download time of reused ones.
    expect(source.noteCache().same?.fetchedAt).toBe('2026-11-28T00:00:00Z');
    expect(source.noteCache().new).toMatchObject({
      content: 'Fresh new',
      fetchedAt: new Date(now).toISOString(),
    });
  });

  it('leaves out a note whose HackMD download comes back empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = fetchUrl(input);
        if (url.endsWith('/overview'))
          return Promise.resolve(overview([note('blank'), note('full')]));
        return Promise.resolve(new Response(url.includes('/blank/') ? ' \n' : 'Body'));
      }),
    );
    const { posts } = await new HackMdSource('writer').getPosts();
    expect(posts.map((post) => post.id)).toEqual(['full']);
  });

  it('gives notes with the same, an emoji-only or a numeric title their own stable slugs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = fetchUrl(input);
        return Promise.resolve(
          url.endsWith('/overview')
            ? overview([
                note('later', {
                  title: 'Daily memes',
                  permalink: undefined,
                  shortId: 'SJCMx',
                  publishedAt: '2026-09-06T08:16:00Z',
                }),
                note('first', {
                  title: 'Daily memes',
                  permalink: undefined,
                  shortId: 'r1XFb',
                  publishedAt: '2026-09-06T08:11:00Z',
                }),
                note('emoji', { title: '🎉', permalink: undefined, shortId: 'Hk2' }),
                note('number', { title: '2', permalink: undefined, shortId: 'Bq7' }),
                note('long-a', { title: 'a'.repeat(90), permalink: undefined, shortId: 'La1' }),
                note('long-b', { title: 'a'.repeat(90), permalink: undefined, shortId: 'Lb2' }),
              ])
            : new Response('Body'),
        );
      }),
    );
    const { posts } = await new HackMdSource('writer').getPosts();
    // The earliest note keeps the plain slug, so adding a duplicate never moves an existing URL.
    expect(posts.map((post) => post.slug)).toEqual([
      'daily-memes-sjcmx',
      'daily-memes',
      'hk2',
      // A bare number would collide with page 2 of the post list.
      '2-bq7',
      'a'.repeat(80),
      // The suffix fits inside the 80-character cap the builder applies again.
      `${'a'.repeat(76)}-lb2`,
    ]);
  });

  it('rejects empty publications and invalid response shapes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(overview([]))),
    );
    await expect(new HackMdSource('writer').getPosts()).rejects.toMatchObject({
      code: 'no_public_articles',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{"secret":"response body"}'))),
    );
    const error = await new HackMdSource('writer').getPosts().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect(String(error)).not.toContain('response body');

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ neither: 'profile nor team' }))),
    );
    await expect(new HackMdSource('writer').getAuthor()).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('downloads at most eight articles concurrently and preserves overview order', async () => {
    let active = 0;
    let maxActive = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = fetchUrl(input);
      if (url.endsWith('/overview'))
        return overview(Array.from({ length: 9 }, (_, index) => note(String(index))));
      const id = url.split('/').at(-2) ?? '';
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, (9 - Number(id)) % 4));
      active -= 1;
      return new Response(`Body ${id}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await new HackMdSource('writer').getPosts();

    expect(maxActive).toBe(8);
    expect(result.posts.map((post) => post.id)).toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
    ]);
    expect(result.posts.map((post) => post.content)).toEqual([
      'Body 0',
      'Body 1',
      'Body 2',
      'Body 3',
      'Body 4',
      'Body 5',
      'Body 6',
      'Body 7',
      'Body 8',
    ]);
  });

  it('retries network errors, rate limits, and temporary server failures at most three times', async () => {
    vi.useFakeTimers();
    for (const failure of ['network', '429', '503'] as const) {
      let attempts = 0;
      const fetchMock = vi.fn((input: string | URL | Request) => {
        const url = fetchUrl(input);
        if (url.endsWith('/overview')) {
          attempts += 1;
          if (attempts < 3) {
            if (failure === 'network') return Promise.reject(new TypeError('network unavailable'));
            return Promise.resolve(
              new Response(null, { status: Number(failure), headers: { 'Retry-After': '0' } }),
            );
          }
          return Promise.resolve(overview([note('one')]));
        }
        return Promise.resolve(new Response('body'));
      });
      vi.stubGlobal('fetch', fetchMock);
      const result = new HackMdSource('writer').getPosts();
      const assertion = expect(result).resolves.toMatchObject({ posts: [{ id: 'one' }] });
      await vi.runAllTimersAsync();
      await assertion;
      expect(attempts).toBe(3);
    }
  });

  it('does not retry permanent client errors or missing resources', async () => {
    for (const [status, code] of [
      [400, 'request_rejected'],
      [401, 'request_rejected'],
      [404, 'profile_not_found'],
    ] as const) {
      const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status })));
      vi.stubGlobal('fetch', fetchMock);
      await expect(new HackMdSource('writer').getPosts()).rejects.toMatchObject({ code });
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  });

  it('honors Retry-After seconds and HTTP dates while capping waits at five seconds', async () => {
    vi.useFakeTimers();
    for (const retryAfter of ['20', 'Thu, 01 Jan 2026 00:00:02 GMT']) {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      let attempts = 0;
      const fetchMock = vi.fn((input: string | URL | Request) => {
        const url = fetchUrl(input);
        if (!url.endsWith('/overview')) return Promise.resolve(new Response('body'));
        attempts += 1;
        return Promise.resolve(
          attempts === 1
            ? new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } })
            : overview([note('one')]),
        );
      });
      vi.stubGlobal('fetch', fetchMock);
      const result = new HackMdSource('writer').getPosts();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      const expectedDelay = retryAfter === '20' ? 5_000 : 2_000;
      await vi.advanceTimersByTimeAsync(expectedDelay - 1);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ posts: [{ id: 'one' }] });
      expect(attempts).toBe(2);
    }
  });

  it('times out each attempt and stops after the third request', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new Error('request aborted', { cause: init.signal?.reason }));
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = new HackMdSource('writer').getPosts();
    const assertion = expect(result).rejects.toMatchObject({ code: 'request_timeout' });
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries a response stream that fails during download', async () => {
    vi.useFakeTimers();
    let articleAttempts = 0;
    const fetchMock = vi.fn((input: string | URL | Request) => {
      if (fetchUrl(input).endsWith('/overview')) return Promise.resolve(overview([note('one')]));
      articleAttempts += 1;
      if (articleAttempts < 3) {
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('partial secret body'));
                controller.error(new Error('stream disconnected'));
              },
            }),
          ),
        );
      }
      return Promise.resolve(new Response('complete body'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = new HackMdSource('writer').getPosts();
    const assertion = expect(result).resolves.toMatchObject({
      posts: [{ content: 'complete body' }],
    });
    await vi.runAllTimersAsync();
    await assertion;
    expect(articleAttempts).toBe(3);
  });

  it('enforces article limits with declared, missing, and misleading Content-Length headers', async () => {
    const oversized = 'x'.repeat(2 * 1024 * 1024 + 1);
    const headerCases: HeadersInit[] = [
      { 'Content-Length': String(oversized.length) },
      {},
      { 'Content-Length': '1' },
    ];
    for (const headers of headerCases) {
      const fetchMock = vi.fn((input: string | URL | Request) =>
        Promise.resolve(
          fetchUrl(input).endsWith('/overview')
            ? overview([note('large'), note('small')])
            : fetchUrl(input).includes('/large/')
              ? new Response(oversized, { headers })
              : new Response('small body'),
        ),
      );
      vi.stubGlobal('fetch', fetchMock);
      // An oversized note is left out; the rest of the profile still syncs.
      const { posts } = await new HackMdSource('writer').getPosts();
      expect(posts.map((post) => post.id)).toEqual(['small']);
    }
  });

  it('enforces profile, overview, article-count, and aggregate body limits', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({ user: { displayName: 'Writer', biography: 'x'.repeat(256 * 1024) } }),
        ),
      ),
    );
    await expect(new HackMdSource('writer').getAuthor()).rejects.toMatchObject({
      code: 'metadata_too_large',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(Response.json({ notes: [], padding: 'x'.repeat(8 * 1024 * 1024) })),
      ),
    );
    await expect(new HackMdSource('writer').getPosts()).rejects.toMatchObject({
      code: 'metadata_too_large',
    });

    // Past 1,000 notes, only the newest 1,000 sync: the oldest one is left out.
    const tooMany = Array.from({ length: 1001 }, (_, index) =>
      note(String(index), { publishedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString() }),
    );
    const countFetch = vi.fn((input: string | URL | Request) =>
      Promise.resolve(
        fetchUrl(input).endsWith('/overview') ? overview(tooMany) : new Response('body'),
      ),
    );
    vi.stubGlobal('fetch', countFetch);
    const newest = await new HackMdSource('writer').getPosts();
    expect(newest.posts).toHaveLength(1000);
    expect(newest.posts.some((post) => post.id === '0')).toBe(false);

    const body = 'x'.repeat(2 * 1024 * 1024);
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) =>
        Promise.resolve(
          fetchUrl(input).endsWith('/overview')
            ? overview(Array.from({ length: 17 }, (_, index) => note(String(index))))
            : new Response(body),
        ),
      ),
    );
    await expect(new HackMdSource('writer').getPosts()).rejects.toMatchObject({
      code: 'sync_too_large',
    });
  });

  it('imports all 1,000 public articles with a larger overview, without downloading private notes', async () => {
    const notes = Array.from({ length: 1000 }, (_, index) =>
      note(String(index), { content: 'summary '.repeat(300) }),
    );
    const metadata = {
      notes: [...notes, note('private', { publishType: 'edit' })],
      meta: { page: 1, total: 1001, totalPages: 1 },
    };
    expect(new TextEncoder().encode(JSON.stringify(metadata)).byteLength).toBeGreaterThan(
      2 * 1024 * 1024,
    );
    const fetchMock = vi.fn((input: string | URL | Request) =>
      Promise.resolve(
        fetchUrl(input).endsWith('/overview')
          ? Response.json(metadata)
          : new Response('Article body'),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await new HackMdSource('writer').getPosts();
    expect(result.posts).toHaveLength(1000);
    expect(result.posts.map((post) => post.id)).toEqual(notes.map((item) => item.id));
    expect(fetchMock).toHaveBeenCalledTimes(1001);
    expect(
      fetchMock.mock.calls.some(([input]) => fetchUrl(input).endsWith('/private/download')),
    ).toBe(false);
  });

  it('accepts 32 MiB of aggregate Markdown without truncation', async () => {
    const body = 'x'.repeat(2 * 1024 * 1024);
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) =>
        Promise.resolve(
          fetchUrl(input).endsWith('/overview')
            ? overview(Array.from({ length: 16 }, (_, index) => note(String(index))))
            : new Response(body),
        ),
      ),
    );
    const result = await new HackMdSource('writer').getPosts();
    expect(result.posts).toHaveLength(16);
    expect(result.posts.every((post) => post.content.length === body.length)).toBe(true);
  });

  it('cancels remaining downloads after a permanent article failure', async () => {
    let aborted = 0;
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = fetchUrl(input);
      if (url.endsWith('/overview'))
        return Promise.resolve(
          overview(Array.from({ length: 10 }, (_, index) => note(String(index)))),
        );
      if (url.endsWith('/0/download')) return Promise.resolve(new Response(null, { status: 403 }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted += 1;
            reject(new Error('request aborted', { cause: init.signal?.reason }));
          },
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(new HackMdSource('writer').getPosts()).rejects.toMatchObject({
      code: 'request_rejected',
    });
    expect(aborted).toBeGreaterThan(0);
    expect(
      fetchMock.mock.calls.some(([input]) => fetchUrl(input as string).endsWith('/8/download')),
    ).toBe(false);
    expect(
      fetchMock.mock.calls.some(([input]) => fetchUrl(input as string).endsWith('/9/download')),
    ).toBe(false);
  });

  it('never includes an external response body in structured errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('credential=should-not-leak', { status: 503 }))),
    );
    vi.useFakeTimers();
    const result = new HackMdSource('writer').getPosts();
    const errorPromise = result.catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error = await errorPromise;
    expect(error).toBeInstanceOf(HackMdSourceError);
    expect(String(error)).not.toContain('should-not-leak');
  });

  it('tells from the list alone whether a sync would import something else', async () => {
    let notes: NoteSeed[] = [];
    let counts = 0;
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = fetchUrl(input);
        requested.push(target);
        counts += 1;
        return Promise.resolve(
          target.endsWith('/overview')
            ? Response.json({ notes: notes.map((item) => ({ ...item, viewCount: counts })) })
            : new Response(target.includes('/empty/') ? '' : 'Body'),
        );
      }),
    );
    const one = note('one', { lastchangeAt: '2026-01-03T00:00:00Z' });
    // A note that cannot be downloaded is not imported, and is not "new" at every check either.
    const empty = note('empty');
    notes = [one, empty];
    const source = new HackMdSource('writer');
    expect(source.importedList()).toBeNull();
    await source.getPosts();
    const imported = source.importedList();
    expect(imported).toMatch(/^[0-9a-f]{64}$/u);
    requested.length = 0;
    notes = [empty, one, note('private', { publishType: 'edit' })];
    expect(await source.currentList()).toBe(imported);
    expect(requested).toEqual(['https://hackmd.io/api/@writer/overview']);
    for (const changed of [
      [one, empty, note('two')],
      [one],
      [{ ...one, lastchangeAt: '2026-01-04T00:00:00Z' }, empty],
      [{ ...one, title: 'Renamed' }, empty],
      [{ ...one, tags: ['tea'] }, empty],
    ]) {
      notes = changed;
      expect(await source.currentList()).not.toBe(imported);
    }
    await expect(source.currentList(AbortSignal.abort(new Error('too late')))).rejects.toThrow(
      'too late',
    );
  });
});

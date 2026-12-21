import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  blogDirections,
  blogDna,
  ContentSourceName,
  HackMdSourceError,
  THEMES,
} from '@vibelog/core';
import type { ContentSource } from '@vibelog/core';
import { createRenderer } from '@vibelog/core';
import { Hono } from 'hono';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactStore } from '../src/ports/artifact-store.js';
import { ProfilePreviewExecutor } from '../src/profile-preview-jobs.js';
import {
  PreviewLeaseLostError,
  type ProfilePreviewRecord,
  type ProfilePreviewStore,
  guessLanguage,
  hackmdNameFromInput,
  hackmdNameSchema,
  isPreviewLabel,
  isReservedBlogHandle,
  previewLabel,
  previewNameKey,
  subdomainOrigin,
  previewVisitAction,
} from '../src/profile-preview.js';
import { profilePreviewPage } from '../src/views.js';

afterEach(() => vi.clearAllMocks());
const renderer = createRenderer({ isolation: 'inline' });
afterAll(() => renderer.close());

const at = new Date('2026-11-27T12:00:00.000Z');
const record = (overrides: Partial<ProfilePreviewRecord> = {}): ProfilePreviewRecord => ({
  id: 'preview',
  nameKey: 'alice',
  hackmdUsername: 'Alice',
  label: previewLabel('alice'),
  state: 'building',
  stage: 'Reading HackMD',
  generation: 1,
  attempts: 1,
  leaseExpiresAt: new Date(at.getTime() + 60_000).toISOString(),
  sourceArtifactId: null,
  draftArtifactId: null,
  language: null,
  title: null,
  author: null,
  contentProfile: null,
  errorMessage: null,
  generatedAt: null,
  expiresAt: null,
  updatedAt: at.toISOString(),
  ...overrides,
});

describe('preview naming', () => {
  it('maps a HackMD name to one stable, case-insensitive preview host', () => {
    expect(previewNameKey('EastSun5566')).toBe('eastsun5566');
    const label = previewLabel(previewNameKey('EastSun5566'));
    expect(label).toBe(previewLabel('eastsun5566'));
    expect(isPreviewLabel(label)).toBe(true);
    expect(isPreviewLabel('try-alice')).toBe(false);
    expect(subdomainOrigin('http://app.localtest.me:3000', label)).toBe(
      `http://${label}.app.localtest.me:3000`,
    );
  });
  it('accepts HackMD names and rejects paths', () => {
    for (const name of ['eastsun5566', 'a.b_c-d', '張三']) expect(hackmdNameSchema.parse(name));
    for (const name of ['', 'a/b', '../x', 'a b'])
      expect(hackmdNameSchema.safeParse(name).success).toBe(false);
  });
  it('keeps blogs off preview hosts and app hosts', () => {
    expect(isReservedBlogHandle(previewLabel('alice'))).toBe(true);
    expect(isReservedBlogHandle('preview')).toBe(true);
    // Existing blogs with other try- handles keep working.
    expect(isReservedBlogHandle('try-anything')).toBe(false);
    expect(isReservedBlogHandle('trying')).toBe(false);
  });
});

describe('preview language', () => {
  it('guesses the blog language from titles', () => {
    expect(guessLanguage(['用 HackMD 寫部落格', '我的筆記'])).toBe('zh-Hant');
    expect(guessLanguage(['Notes on Rust', 'Weekly log'])).toBe('en');
    expect(guessLanguage(['123'])).toBe('en');
  });
});

describe('what a visit does', () => {
  const minutes = (count: number) => new Date(at.getTime() + count * 60_000).toISOString();
  it('creates a missing preview and serves a fresh one', () => {
    expect(previewVisitAction(null, at)).toBe('create');
    expect(previewVisitAction(record({ state: 'ready', expiresAt: minutes(5) }), at)).toBe('serve');
    expect(previewVisitAction(record({ state: 'ready', expiresAt: minutes(-1) }), at)).toBe(
      'refresh',
    );
  });
  it('waits for running work and resends work nobody picked up', () => {
    expect(previewVisitAction(record({ state: 'queued', updatedAt: minutes(-1) }), at)).toBe(
      'wait',
    );
    expect(previewVisitAction(record({ state: 'queued', updatedAt: minutes(-3) }), at)).toBe(
      'redispatch',
    );
    expect(previewVisitAction(record({ leaseExpiresAt: minutes(1) }), at)).toBe('wait');
    expect(previewVisitAction(record({ leaseExpiresAt: minutes(-1) }), at)).toBe('redispatch');
  });
  it('shows a recent failure and retries an old one', () => {
    expect(previewVisitAction(record({ state: 'failed', updatedAt: minutes(-1) }), at)).toBe(
      'none',
    );
    expect(previewVisitAction(record({ state: 'failed', updatedAt: minutes(-6) }), at)).toBe(
      'refresh',
    );
  });
});

describe('preview builds', () => {
  const source = (getPosts: ContentSource['getPosts']): ContentSource => ({
    name: ContentSourceName.HACKMD,
    getPosts,
    getAuthor: () => Promise.resolve({ name: 'Alice', bio: 'Writes about tea.' }),
  });
  const posts = [
    {
      id: '1',
      title: 'Brewing notes',
      content: '# Brewing\n\nGreen tea at 80°C.',
      slug: 'brewing-notes',
      date: '2026-11-01T00:00:00.000Z',
      tags: ['tea'],
    },
  ];
  function setup(lease: ProfilePreviewRecord | null) {
    const store = {
      claim: vi.fn(() => Promise.resolve(lease)),
      setStage: vi.fn(() => Promise.resolve()),
      complete: vi.fn(() => Promise.resolve(['old-source', 'old-draft'])),
      fail: vi.fn(() => Promise.resolve()),
    };
    const artifacts = {
      uploadDirectory: vi.fn((_id: string, _directory: string) => Promise.resolve()),
      deleteArtifact: vi.fn((_id: string) => Promise.resolve()),
    };
    return { store, artifacts };
  }
  const config = {
    appOrigin: 'https://vibelog.example',
    hackmdBaseUrl: 'https://hackmd.io',
  };

  it('builds with the default V3 design and removes the previous generation', async () => {
    const { store, artifacts } = setup(record());
    const uploaded: Record<string, string> = {};
    artifacts.uploadDirectory.mockImplementation((id: string, directory: string) => {
      // The build directory is removed afterwards: read what would be uploaded now.
      const page = join(directory, 'index.html');
      if (existsSync(page)) uploaded[id] = readFileSync(page, 'utf8');
      return Promise.resolve();
    });
    const executor = new ProfilePreviewExecutor(
      store as unknown as ProfilePreviewStore,
      artifacts as unknown as ArtifactStore,
      config,
      { contentSource: () => source(() => Promise.resolve({ posts })), renderer },
    );
    expect(await executor.execute('preview')).toEqual({ message: 'Preview ready' });
    const [, result] = store.complete.mock.calls[0] as unknown as [
      unknown,
      Record<string, unknown>,
    ];
    expect(result).toMatchObject({ title: "Alice's blog", author: 'Alice' });
    expect(result).not.toHaveProperty('design');
    const home = Object.values(uploaded)[0] ?? '';
    expect(home).toContain('Brewing notes');
    expect(home).toContain(`https://${previewLabel('alice')}.vibelog.example/`);
    expect(artifacts.uploadDirectory).toHaveBeenCalledTimes(2);
    expect(artifacts.deleteArtifact.mock.calls.map(([id]) => id)).toEqual([
      'old-source',
      'old-draft',
    ]);
  });
  it('builds with the look its Blog DNA suggests (ADR-036)', async () => {
    const { store, artifacts } = setup(record());
    let css = '';
    artifacts.uploadDirectory.mockImplementation((_id: string, directory: string) => {
      for (const entry of readdirSync(directory, { recursive: true, encoding: 'utf8' }))
        if (entry.endsWith('.css')) css += readFileSync(join(directory, entry), 'utf8');
      return Promise.resolve();
    });
    const code = (id: string) => ({
      ...posts[0],
      id,
      slug: `code-${id}`,
      title: `Code ${id}`,
      content: '# Code\n\n```js\nconsole.log(1);\n```',
    });
    const executor = new ProfilePreviewExecutor(
      store as unknown as ProfilePreviewStore,
      artifacts as unknown as ArtifactStore,
      config,
      {
        contentSource: () => source(() => Promise.resolve({ posts: [code('1'), code('2')] })),
        renderer,
      },
    );
    expect(await executor.execute('preview')).toEqual({ message: 'Preview ready' });
    expect(css).toMatch(/--content-width:\s*52rem/u);
  });

  it('keeps the latest posts for the starting-look cards (ADR-037)', async () => {
    const { store, artifacts } = setup(record());
    const post = (id: string, date: string) => ({
      ...posts[0],
      id,
      slug: `post-${id}`,
      title: `Post ${id}`,
      date,
    });
    const executor = new ProfilePreviewExecutor(
      store as unknown as ProfilePreviewStore,
      artifacts as unknown as ArtifactStore,
      config,
      {
        contentSource: () =>
          source(() =>
            Promise.resolve({
              posts: [
                post('1', '2026-09-01T00:00:00.000Z'),
                post('2', '2026-11-01T00:00:00.000Z'),
                post('3', '2026-10-01T00:00:00.000Z'),
              ],
            }),
          ),
        renderer,
      },
    );
    await executor.execute('preview');
    expect(store.complete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        samplePosts: [
          { title: 'Post 2', publishedAt: expect.stringMatching(/^2026-11-01/u) as unknown },
          { title: 'Post 3', publishedAt: expect.stringMatching(/^2026-10-01/u) as unknown },
        ],
      }),
    );
  });

  it('records the public reason and drops partial uploads when HackMD fails', async () => {
    const lease = record();
    const { store, artifacts } = setup(lease);
    const executor = new ProfilePreviewExecutor(
      store as unknown as ProfilePreviewStore,
      artifacts as unknown as ArtifactStore,
      config,
      {
        contentSource: () =>
          source(() => Promise.reject(new HackMdSourceError('profile_not_found', 'missing'))),
      },
    );
    expect(await executor.execute('preview')).toEqual({ failed: true });
    expect(store.fail).toHaveBeenCalledWith(
      lease,
      'HackMD has no public profile with that username. Check it and try again.',
    );
    expect(store.complete).not.toHaveBeenCalled();
    expect(artifacts.deleteArtifact).toHaveBeenCalledTimes(2);
  });
  it('treats duplicate deliveries and lost leases as no-ops', async () => {
    const idle = setup(null);
    expect(
      await new ProfilePreviewExecutor(
        idle.store as unknown as ProfilePreviewStore,
        idle.artifacts as unknown as ArtifactStore,
        config,
      ).execute('preview'),
    ).toEqual({ duplicate: true });
    const lost = setup(record());
    lost.store.complete.mockRejectedValueOnce(new PreviewLeaseLostError());
    expect(
      await new ProfilePreviewExecutor(
        lost.store as unknown as ProfilePreviewStore,
        lost.artifacts as unknown as ArtifactStore,
        config,
        { contentSource: () => source(() => Promise.resolve({ posts })), renderer },
      ).execute('preview'),
    ).toEqual({ duplicate: true });
    expect(lost.store.fail).not.toHaveBeenCalled();
  });
});

describe('hackmdNameFromInput', () => {
  it('finds the name in a bare name, an @name or a profile URL', () => {
    for (const input of [
      'alice',
      ' @alice ',
      'hackmd.io/@alice',
      'https://hackmd.io/@alice',
      'https://www.HackMD.io/@alice/',
      'https://hackmd.io/@alice?tab=notes#top',
    ])
      expect(hackmdNameFromInput(input), input).toBe('alice');
    expect(hackmdNameFromInput('陳小明')).toBe('陳小明');
  });

  it('returns null when no valid name is in the input', () => {
    for (const input of [
      '',
      '   ',
      '@',
      'https://hackmd.io/',
      'a b',
      '<script>',
      'https://example.com/@alice',
      'hackmd.io/s/AbCdEf',
      'https://hackmd.io/team/notes/abc',
      'https://hackmd.io/AbCdEfGh?view',
      'hackmd.io',
    ])
      expect(hackmdNameFromInput(input), input).toBeNull();
  });
});

describe('the preview page', () => {
  const page = async (
    styleNotes?: { saw: string; chose: string }[],
    looks?: Parameters<typeof profilePreviewPage>[0]['looks'],
  ) =>
    (
      await new Hono()
        .get('/', (c) =>
          c.html(
            profilePreviewPage({
              name: 'alice',
              state: 'ready',
              frameUrl: 'https://try.example/',
              claimUrl: '/@alice/edit',
              ...(styleNotes ? { styleNotes } : {}),
              ...(looks ? { looks } : {}),
            }),
          ),
        )
        .request('/')
    ).text();

  it('says what the look was chosen from, and only when something was', async () => {
    expect(
      await page([{ saw: 'Code in most posts', chose: 'a sans font and a wider column for code' }]),
    ).toContain(
      'Styled from these notes: code in most posts → a sans font and a wider column for code.',
    );
    expect(await page([])).not.toContain('Styled from these notes');
    expect(await page()).not.toContain('Styled from these notes');
  });

  it('draws three starting looks with the writer’s own titles (ADR-037)', async () => {
    const directions = blogDirections(
      blogDna({
        profile: {
          postCount: 3,
          tagCount: 1,
          averageLength: 'medium',
          codeUsage: 'frequent',
          imageUsage: 'none',
          mathUsage: 'none',
        },
        language: 'en',
      }),
    );
    const html = await page(undefined, {
      blogTitle: 'Alice <Tea>',
      posts: [{ title: 'Brewing notes', publishedAt: '2026-11-01T00:00:00.000Z' }],
      directions,
      picked: 'terminal',
      fromNotes: true,
    });
    expect(html).toContain('Choose a starting look');
    expect(html.match(/class="look-choice"/gu)).toHaveLength(3);
    expect(html).toContain('Alice &lt;Tea&gt;');
    expect(html).toContain('Brewing notes');
    expect(html).toContain('Nov 1, 2026');
    expect(html).toContain('data-look="terminal"');
    expect(html).toMatch(/href="\/@alice\?look=terminal"[^>]*aria-current="true"/u);
    expect(html.match(/aria-current="true"/gu)).toHaveLength(1);
    expect(html).toContain(
      '<strong>Classic</strong> · Sans, Light, Cool<span> · Suggested from your notes</span>',
    );
    expect(await page()).not.toContain('Choose a starting look');
    const plain = await page(undefined, {
      blogTitle: 'Alice',
      posts: [],
      directions,
      fromNotes: false,
    });
    expect(plain).toContain('<span> · Default</span>');
    expect(plain).not.toContain('Suggested from your notes');
  });
});

describe('the look cards in app.css', () => {
  it('use the colors and typeface of every curated theme', () => {
    const css = readFileSync(join(import.meta.dirname, '../src/styles/app.css'), 'utf8');
    for (const theme of THEMES) {
      const rule = new RegExp(`\\.look\\[data-look="${theme.key}"\\] \\{([^}]*)\\}`, 'u').exec(
        css,
      )?.[1];
      expect(rule, theme.key).toBeDefined();
      const value = (name: string) =>
        new RegExp(`--look-${name}:\\s*([^;]+);`, 'u').exec(rule ?? '')?.[1]?.trim();
      expect(value('bg')).toBe(theme.values['--background']);
      expect(value('text')).toBe(theme.values['--text']);
      expect(value('muted')).toBe(theme.values['--muted']);
      expect(value('border')).toBe(theme.values['--border']);
      expect(value('accent')).toBe(theme.values['--accent']);
      expect(value('font')).toBe(theme.values['--font-body']);
    }
  });
});

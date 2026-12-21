import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import type { WorkspaceChange } from '../src/design/changes.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { THEMES, writeRootTokens } from '../src/design/style.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import { createRenderer } from '../src/renderer/renderer.js';
import {
  newReadabilityIssues,
  readability,
  readabilityKey,
  readabilityReport,
  READABILITY_CJK_FONT,
  READABILITY_CONTRAST,
  READABILITY_FONT_SIZE,
  READABILITY_LINE_HEIGHT,
  READABILITY_LINE_LENGTH,
} from '../src/security/readability.js';
import {
  applyTransaction,
  initialWorkspaceState,
  type WorkspaceState,
} from '../src/workspace/transaction.js';
import { SITE, fixtureSnapshot } from './helpers.js';

const THEME = 'styles/theme.css';
const ROOT =
  ':root { --background: #ffffff; --surface: #f7f7f5; --text: #1f2328; --muted: #59636e; --accent: #075985; --content-width: 40rem; --font-body: system-ui, "Noto Sans TC", sans-serif; }';
const check = (css: string, language = 'en') => readability([{ path: THEME, css }], language);
const codes = (css: string, language = 'en') => check(css, language).map((issue) => issue.code);

let design: DesignWorkspace;
beforeAll(async () => {
  design = await loadBundledDesign();
});

describe('readability', () => {
  it('finds nothing in the default design and the curated themes, in English and Chinese', () => {
    const css = design.files[THEME] ?? '';
    for (const language of ['en', 'zh-TW', 'ja', 'ko-KR']) {
      expect(check(css, language)).toEqual([]);
      for (const theme of THEMES)
        expect(check(writeRootTokens(css, theme.values), language), theme.key).toEqual([]);
      // The wide column Blog DNA suggests for code and images.
      expect(check(writeRootTokens(css, { '--content-width': '52rem' }), language)).toEqual([]);
    }
  });

  it('measures text, secondary text and links on the background and on surfaces', () => {
    const found = check(
      ROOT.replace('--muted: #59636e', '--muted: #a0a0a0').replace(
        '--accent: #075985',
        '--accent: #c8c8c8',
      ),
    );
    expect(found.map((issue) => [issue.code, issue.token, issue.against])).toEqual([
      [READABILITY_CONTRAST, '--muted', '--background'],
      [READABILITY_CONTRAST, '--accent', '--background'],
      [READABILITY_CONTRAST, '--muted', '--surface'],
      [READABILITY_CONTRAST, '--accent', '--surface'],
    ]);
    expect(found[0]).toMatchObject({ target: '4.5:1', min: 4.5, path: THEME });
    expect(found[0]?.measured).toBeLessThan(4.5);
    expect(found[1]).toMatchObject({ target: '3:1', min: 3 });
    // Colors through other tokens resolve; translucent or computed ones cannot be decided.
    expect(
      codes(
        ':root { --ink: #111111; --background: #ffffff; --text: var(--ink); --muted: rgb(0 0 0 / 30%); --accent: color-mix(in srgb, red, blue); --surface: transparent; --font-body: serif; }',
      ),
    ).toEqual([]);
  });

  it('checks literal font sizes, with a higher floor for body text and clamp minimums', () => {
    const found = check(
      `${ROOT}
body { font-size: 15px; }
.note { font-size: 0.7rem; }
.meta { font-size: x-small; }
.title { font-size: clamp(0.6rem, 2vw, 2rem); }
.ok { font-size: 0.75rem; }
.token { font-size: var(--small); }
.vibe-post-content { font-size: 0.95em; }`,
    );
    expect(found.map((issue) => [issue.selector, issue.value, issue.target])).toEqual([
      ['body', '15px', '16px'],
      ['.note', '0.7rem', '0.75rem'],
      ['.meta', 'x-small', '0.75rem'],
      ['.title', 'clamp(0.6rem,2vw,2rem)', '0.75rem'],
      ['.vibe-post-content', '0.95em', '1em'],
    ]);
    expect(found.every((issue) => issue.code === READABILITY_FONT_SIZE)).toBe(true);
    expect(found[0]?.line).toBe(2);
  });

  it('asks for more line height in body text, more still in CJK', () => {
    const css = `${ROOT}
body { line-height: 1.55; }
.vibe-post-content { line-height: normal; }
h1 { line-height: 1.1; }`;
    expect(check(css).map((issue) => [issue.code, issue.selector, issue.target])).toEqual([
      [READABILITY_LINE_HEIGHT, '.vibe-post-content', '1.5'],
    ]);
    expect(check(css, 'zh-TW').map((issue) => [issue.selector, issue.target])).toEqual([
      ['body', '1.6'],
      ['.vibe-post-content', '1.6'],
    ]);
  });

  it('estimates the line length from the column width and the body font size', () => {
    const width = (value: string, body = '') =>
      check(
        `${ROOT.replace('--content-width: 40rem', `--content-width: ${value}`)}${body}`,
        'zh-TW',
      );
    expect(width('40rem')).toEqual([]);
    expect(width('60rem')[0]).toMatchObject({
      code: READABILITY_LINE_LENGTH,
      token: '--content-width',
      value: '60',
      min: 20,
      max: 50,
    });
    // A larger body font fits fewer characters in the same column.
    expect(width('60rem', ' body { font-size: 1.25rem; }')).toEqual([]);
    expect(width('18rem')[0]?.value).toBe('18');
    expect(width('min(40rem, 100%)')).toEqual([]);
    // Latin text fits about two characters per em.
    expect(check(ROOT.replace('40rem', '60rem')).map((issue) => issue.value)).toEqual(['120']);
  });

  it('asks a CJK blog for a CJK font in the body stack', () => {
    const mono = ROOT.replace(
      'system-ui, "Noto Sans TC", sans-serif',
      'ui-monospace, Menlo, monospace',
    );
    expect(codes(mono, 'en')).toEqual([]);
    expect(codes(mono, 'zh-TW')).toEqual([READABILITY_CJK_FONT]);
    expect(codes(mono, 'ja')).toEqual([READABILITY_CJK_FONT]);
    expect(codes(mono.replace('monospace;', '"Hiragino Sans", monospace;'), 'ja')).toEqual([]);
  });

  it('tells new issues from ones the design had', () => {
    const before = check(ROOT.replace('#59636e', '#a0a0a0'));
    const after = check(`${ROOT.replace('#59636e', '#a0a0a0')} .x { font-size: 8px; }`);
    expect(newReadabilityIssues(before, after).map((issue) => issue.code)).toEqual([
      READABILITY_FONT_SIZE,
    ]);
    // A worse value of the same issue is not a new one.
    expect(newReadabilityIssues(before, check(ROOT.replace('#59636e', '#b0b0b0')))).toEqual([]);
  });

  it('offers fixes that clear the issue', () => {
    const fixAll = (css: string, language: string) => {
      const issues = check(css, language);
      const values = Object.fromEntries(
        issues.flatMap((issue) => (issue.fix ? [[issue.fix.token, issue.fix.value]] : [])),
      );
      return { issues, fixed: writeRootTokens(css, values) };
    };
    const bad = ROOT.replace('--muted: #59636e', '--muted: #9aa8b8')
      .replace('--accent: #075985', '--accent: #c8e0f0')
      .replace('--content-width: 40rem', '--content-width: 70rem')
      .replace('system-ui, "Noto Sans TC", sans-serif', 'Georgia, serif');
    const { issues, fixed } = fixAll(bad, 'zh-TW');
    expect(issues.map((issue) => issue.code)).toEqual([
      READABILITY_CONTRAST,
      READABILITY_CONTRAST,
      READABILITY_CONTRAST,
      READABILITY_CONTRAST,
      READABILITY_LINE_LENGTH,
      READABILITY_CJK_FONT,
    ]);
    expect(check(fixed, 'zh-TW')).toEqual([]);
    // The muted color keeps its hue: still a blue-grey, only darker.
    const muted = /--muted: (#[0-9a-f]{6})/u.exec(fixed)?.[1] ?? '';
    expect(Number.parseInt(muted.slice(5, 7), 16)).toBeGreaterThan(
      Number.parseInt(muted.slice(1, 3), 16),
    );
    expect(fixed).toContain('--content-width: 50rem');
    expect(fixed).toContain('--font-body: Georgia, "Noto Serif TC", "Songti TC", serif');
    // A dark page lightens instead; a narrow column widens.
    const dark = fixAll(
      ROOT.replace('--background: #ffffff', '--background: #16181d')
        .replace('--surface: #f7f7f5', '--surface: #1f232a')
        .replace('--text: #1f2328', '--text: #555a60')
        .replace('--muted: #59636e', '--muted: #9aa4b2')
        .replace('--accent: #075985', '--accent: #7cc4fa')
        .replace('--content-width: 40rem', '--content-width: 15rem'),
      'en',
    );
    expect(dark.issues.map((issue) => issue.token)).toEqual([
      '--text',
      '--text',
      '--content-width',
    ]);
    expect(check(dark.fixed)).toEqual([]);
    expect(dark.fixed).toContain('--content-width: 20rem');
    // Japanese gets Japanese families; a sans stack keeps its generic families last.
    expect(
      fixAll(
        ROOT.replace('system-ui, "Noto Sans TC", sans-serif', 'Inter, system-ui, sans-serif'),
        'ja',
      ).fixed,
    ).toContain(
      '--font-body: Inter, "Noto Sans JP", "Hiragino Sans", "Yu Gothic", system-ui, sans-serif',
    );
  });

  it('leaves a column in percent to the browser', () => {
    const { issues, checked } = readabilityReport(
      [{ path: THEME, css: ROOT.replace('--content-width: 40rem', '--content-width: 90%') }],
      'en',
    );
    expect(issues).toEqual([]);
    expect(checked).not.toContain(
      readabilityKey({ code: READABILITY_LINE_LENGTH, path: THEME, token: '--content-width' }),
    );
  });

  it('lists every check it could measure, passing or not', () => {
    const { checked } = readabilityReport(
      [
        {
          path: THEME,
          css: `${ROOT.replace('--accent: #075985', '--accent: color-mix(in srgb, red, blue)')}
body { font-size: var(--size); line-height: 1.7; }
.note { font-size: 0.8rem; }`,
        },
      ],
      'zh-TW',
    );
    const key = (code: string, place: { selector?: string; token?: string; against?: string }) =>
      readabilityKey({ code, path: THEME, ...place });
    expect(checked).toEqual(
      expect.arrayContaining([
        key(READABILITY_CONTRAST, { token: '--muted', against: '--surface' }),
        key(READABILITY_FONT_SIZE, { selector: '.note' }),
        key(READABILITY_LINE_HEIGHT, { selector: 'body' }),
        key(READABILITY_LINE_LENGTH, { token: '--content-width' }),
        key(READABILITY_CJK_FONT, { token: '--font-body' }),
      ]),
    );
    // What cannot be decided is not measured: a mixed color, a size through a token.
    expect(checked).not.toContain(
      key(READABILITY_CONTRAST, { token: '--accent', against: '--background' }),
    );
    expect(checked).not.toContain(key(READABILITY_FONT_SIZE, { selector: 'body' }));
  });

  it('skips stylesheets it cannot parse', () => {
    expect(() => check('body {')).not.toThrow();
  });
});

describe('readability in transactions (ADR-040)', () => {
  const renderer = createRenderer({ isolation: 'inline' });
  afterAll(() => renderer.close());
  let content: ContentSnapshot;
  let start: WorkspaceState;
  beforeAll(async () => {
    content = await fixtureSnapshot();
    start = initialWorkspaceState(design);
  }, 60_000);

  const run = (changes: WorkspaceChange[], byAi: boolean, state = start) =>
    applyTransaction({
      state,
      input: { expectedSequence: state.sequence, changes },
      renderer,
      content,
      siteUrl: SITE,
      ...(byAi
        ? { writerText: { request: 'Make it calmer' }, readability: { language: 'en' } }
        : {}),
    });
  const muted = (value: string): WorkspaceChange[] => [
    { type: 'replace', path: THEME, oldText: '--muted: #59636e', newText: `--muted: ${value}` },
  ];

  it('refuses an AI change that adds an issue and lets the writer make it', async () => {
    const refused = await run(muted('#b0b0b0'), true);
    expect(refused.ok).toBe(false);
    expect(refused.diagnostics).toContainEqual(
      expect.objectContaining({
        severity: 'error',
        code: READABILITY_CONTRAST,
        path: THEME,
        message: expect.stringContaining('--muted on --background') as unknown,
      }),
    );
    expect((await run(muted('#b0b0b0'), false)).ok).toBe(true);
  });

  it('does not block an AI change on an issue the design already had', async () => {
    const low = await run(muted('#b0b0b0'), false);
    if (!low.ok) throw new Error('setup failed');
    const result = await run(
      [
        {
          type: 'write',
          path: THEME,
          content: `${low.state.workspace.files[THEME] ?? ''}\nh1 { letter-spacing: 0.01em; }\n`,
        },
      ],
      true,
      low.state,
    );
    expect(result.ok).toBe(true);
  });
});

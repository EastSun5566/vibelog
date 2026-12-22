import { loadBundledDesign } from '@vibelog/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { applyMode, applyTheme, THEMES, writeStyle } from '../src/studio-client/style.js';
import { lineText, summarize } from '../src/studio-client/summary.js';

const THEME = 'styles/theme.css';
let files: Record<string, string> = {};
beforeAll(async () => {
  files = (await loadBundledDesign()).files;
});
const css = () => files[THEME] ?? '';
const replaced = (from: string, to: string) => {
  expect(css()).toContain(from);
  return css().replace(from, to);
};
const linesOf = (after: Record<string, string>) => summarize(files, { ...files, ...after }).lines;
const textOf = (after: Record<string, string>) => linesOf(after).map(lineText);

describe('Change summaries (ADR-041)', () => {
  it('has no lines when nothing changed', () => {
    expect(textOf({})).toEqual([]);
  });

  it('names a curated theme instead of the tokens it sets', () => {
    const paper = THEMES.find((theme) => theme.key === 'paper');
    if (!paper) throw new Error('no theme');
    expect(textOf({ [THEME]: applyTheme(css(), paper) })).toEqual(['Theme: Classic → Paper']);
    expect(
      textOf({ [THEME]: writeStyle(applyTheme(css(), paper), { '--content-width': '40rem' }) }),
    ).toEqual(['Theme: Classic → Paper', 'Column width: 46rem → 40rem']);
  });

  it('tells colors, links, typeface and light or dark by their values', () => {
    expect(textOf({ [THEME]: writeStyle(css(), { '--accent': '#c2410c' }) })).toEqual([
      'Links and highlights: #075985 → #c2410c',
    ]);
    expect(
      textOf({
        [THEME]: writeStyle(css(), {
          '--background': '#fffdf8',
          '--muted': 'color-mix(in srgb, black, white)',
          '--font-body': '"Fira Sans", sans-serif',
        }),
      }),
    ).toEqual([
      'Colors: background #ffffff → #fffdf8, secondary text changed',
      'Typeface: Sans → Fira Sans',
    ]);
    expect(
      textOf({ [THEME]: writeStyle(applyMode(css(), 'dark'), { '--accent': '#f5b041' }) }),
    ).toEqual(['Light or dark: Light → Dark', 'Links and highlights: #075985 → #f5b041']);
  });

  it('outlines what reads a token, through other tokens too', () => {
    const before = {
      ...files,
      [THEME]: `${replaced('--radius: 6px;', '--radius: 6px; --kicker: var(--accent);')}
.kicker { color: var(--kicker) }`,
    };
    const [line] = summarize(before, {
      ...before,
      [THEME]: writeStyle(before[THEME], { '--accent': '#c2410c' }),
    }).lines;
    expect(line?.selectors).toEqual(expect.arrayContaining(['a', '.kicker', '.prose .callout']));
    expect(line?.selectors).not.toContain('.site-title');
  });

  it('tells rules property by property, for elements it can name', () => {
    expect(
      textOf({
        [THEME]: replaced(
          '.post-card-title { font-size: 1.3rem;',
          '.post-card-title { font-size: 1.6rem;',
        ),
      }),
    ).toEqual(['Post titles in lists: text size 1.3rem → 1.6rem']);
    expect(
      textOf({
        [THEME]: replaced(
          '.post-card { padding-block: 1.25rem; border-block-end: 1px solid var(--border); }',
          '.post-card { padding: 1rem; margin-block: 1rem; border-radius: 12px; }',
        ),
      }),
    ).toEqual(['Post cards: spacing changed, border removed, corner rounding 12px']);
    // Token values are written in: the color is what the reader sees.
    expect(
      textOf({
        [THEME]: replaced(
          '.site-nav a { color: var(--muted);',
          '.site-nav a { color: var(--accent);',
        ),
      }),
    ).toEqual(['Links in the menu: color #59636e → #075985']);
    expect(
      textOf({ [THEME]: replaced('.post-card-title a:hover { color: var(--accent); }', '') }),
    ).toEqual(['Links in post titles when pointed at: styles removed']);
    expect(textOf({ [THEME]: replaced('line-height: 1.7;', 'line-height: 1.8;') })).toEqual([
      'Whole page: line spacing 1.7 → 1.8',
    ]);
    // A second rule for the same selector is left: its styles are not gone.
    const twice = { ...files, [THEME]: `${css()}\nbody { background: #fafafa }` };
    expect(summarize(twice, files).lines.map(lineText)).toEqual([
      'Whole page: background no longer set',
    ]);
    expect(
      textOf({ [THEME]: `${css()}@media (max-width: 40rem) { .prose h2 { font-size: 1.4rem } }` }),
    ).toEqual(['Headings (h2) in posts on small screens: text size 1.4rem']);
  });

  it('shows a selector as written when it does not say what it styles', () => {
    for (const selector of [
      '.masthead h1',
      '.prose :not(pre) > code',
      'a[rel="me, author"]',
      '.hero a',
      '.constructor',
      'h2 + p',
    ]) {
      const [line] = linesOf({ [THEME]: `${css()}${selector} { opacity: 0.9 }` });
      expect(line?.label, selector).toEqual([{ text: selector, code: true }]);
    }
    const [line] = linesOf({
      [THEME]: `${css()}@container (width > 30rem) { .post-card { border-color: red } }`,
    });
    expect(line && lineText(line)).toBe('Post cards @container (width > 30rem): border changed');
  });

  it('names layout files and sliders, and says when edits show nothing', () => {
    const manifest = JSON.parse(files['manifest.json'] ?? '{}') as Record<string, unknown>;
    const knob = {
      label: 'Heading size',
      token: '--heading-size',
      unit: 'rem',
      min: 1.5,
      max: 4,
      step: 0.25,
    };
    expect(
      textOf({
        'templates/home.liquid': `${files['templates/home.liquid'] ?? ''}\n<hr>`,
        'components/hero.liquid': '<p>hi</p>',
        'manifest.json': JSON.stringify({ ...manifest, knobs: [knob] }),
        [THEME]: replaced('--radius: 6px;', '--radius: 6px; --heading-size: 2rem;'),
      }),
    ).toEqual([
      'Heading size: 2rem',
      'Sliders in Style: Heading size added',
      'Layout: components/hero.liquid added, home page changed',
    ]);
    const other =
      'Other stylesheet edits: comments, order, animations or the same values written differently';
    expect(textOf({ [THEME]: `/* note */ ${css()}` })).toEqual([other]);
    expect(
      textOf({
        [THEME]: replaced('.site-title { color: var(--text);', '.site-title { color: #1f2328;'),
      }),
    ).toEqual([other]);
  });

  it('puts what it can name before what it cannot, and removed styles last', () => {
    const after = `${replaced('.eyebrow { text-transform: uppercase; letter-spacing: 0.08em; font-size: 0.8rem; }', '')}
.hero { opacity: 0.9 }
.site-footer { font-size: 1rem }`;
    const lines = linesOf({ [THEME]: writeStyle(after, { '--accent': '#c2410c' }) });
    expect(lines.map((line) => line.label[0]?.text)).toEqual([
      'Links and highlights',
      'Footer',
      '.hero',
      '.eyebrow',
    ]);
    expect(lines[1]?.rules.length).toBe(1);
  });
});

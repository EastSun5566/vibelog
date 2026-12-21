import { readFileSync } from 'node:fs';
import { checkDesignTokens, DESIGN_TOKENS, readRootTokens } from '@vibelog/core';
import { describe, expect, it } from 'vitest';
import {
  applyAccent,
  applyDefaultLook,
  applyDirection,
  applyFont,
  applyMode,
  applyTheme,
  blogDirections,
  contrast,
  FONTS,
  hasDirection,
  hasLook,
  readStyle,
  REQUIRED_TOKENS,
  rollAccent,
  rollFont,
  rollTheme,
  safeAccents,
  shuffleAll,
  stylesheetOf,
  THEMES,
  writeStyle,
} from '../src/studio-client/style.js';

const defaultCss = readFileSync(
  new URL('../../core/defaults/default/styles/theme.css', import.meta.url),
  'utf8',
);

describe('Studio style controls', () => {
  it('reads the default design as the Classic theme', () => {
    expect(readStyle(defaultCss)).toMatchObject({
      mode: 'light',
      accent: '#075985',
      font: 'sans',
      theme: 'classic',
    });
  });

  it('changes only the :root variables and keeps every other line', () => {
    const next = applyAccent(defaultCss, '#C2410C');
    expect(readStyle(next)?.accent).toBe('#c2410c');
    const rest = (css: string) => css.slice(css.indexOf('}') + 1);
    expect(rest(next)).toBe(rest(defaultCss));
    expect(next.match(/--accent:/gu)).toHaveLength(1);
  });

  it('applies a theme, a mode and a typeface, and recognises the result', () => {
    const paper = THEMES.find((theme) => theme.key === 'paper');
    if (!paper) throw new Error('missing theme');
    const themed = applyTheme(defaultCss, paper);
    expect(readStyle(themed)).toMatchObject({ theme: 'paper', font: 'serif', mode: 'light' });

    const dark = applyMode(themed, 'dark');
    expect(readStyle(dark)).toMatchObject({ mode: 'dark', theme: null, accent: '#c2410c' });
    expect(dark).toContain('color-scheme: dark;');

    expect(readStyle(applyFont(dark, 'mono'))?.font).toBe('mono');
  });

  it('adds a missing variable instead of failing', () => {
    const css =
      ':root {\n  --background: #fff;\n  --text: #111;\n  --accent: #00f;\n  --font-body: serif;\n}\nbody { color: var(--text); }\n';
    const next = writeStyle(css, { '--surface': '#eee' });
    expect(next).toContain('--surface: #eee;');
    expect(next.endsWith('body { color: var(--text); }\n')).toBe(true);
    expect(readStyle(css)?.font).toBeNull();
  });

  it('turns the controls off for a stylesheet without the variables', () => {
    expect(readStyle('body { color: red; }')).toBeNull();
    expect(readStyle(':root { --accent: red; }')).toBeNull();
    expect(writeStyle('body {}', { '--accent': '#000000' })).toBe('body {}');
  });

  it('ignores a value that is not a #rrggbb color', () => {
    expect(applyAccent(defaultCss, 'red; } body { display: none')).toBe(defaultCss);
  });

  it('does not mistake a longer variable name for the one it edits', () => {
    const css =
      ':root { --accent-soft: #eee; --accent: #111111; --background: #fff; --text: #000; --font-body: serif; }';
    const next = applyAccent(css, '#222222');
    expect(next).toContain('--accent-soft: #eee;');
    expect(next).toContain('--accent: #222222;');
  });

  it('changes every declaration of a repeated variable, as the browser uses the last one', () => {
    const css =
      ':root { --accent: #111111; --background: #fff; --text: #000; --font-body: serif; --accent: #333333; }';
    const next = applyAccent(css, '#222222');
    expect(next.match(/--accent: #222222;/gu)).toHaveLength(2);
    expect(readStyle(next)?.accent).toBe('#222222');
  });

  it('reads and edits a last declaration that has no semicolon', () => {
    const css = ':root{--background:#fff;--text:#000;--font-body:serif;--accent:#111111}';
    expect(readStyle(css)?.accent).toBe('#111111');
    const next = applyAccent(css, '#222222');
    expect(next).toBe(':root {--background:#fff;--text:#000;--font-body:serif;--accent:#222222;}');
    const added = writeStyle(':root{--text:#000}', { '--surface': '#eeeeee' });
    expect(added).toBe(':root {--text:#000;\n  --surface: #eeeeee;\n}');
    expect(readStyle(added)).toBeNull();
  });

  it('measures contrast and finds the stylesheet from the manifest', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 0);
    expect(contrast('red', '#ffffff')).toBeNull();
    expect(
      stylesheetOf({ 'manifest.json': '{"styles":["css/site.css"]}', 'css/site.css': '' }),
    ).toBe('css/site.css');
    expect(stylesheetOf({ 'manifest.json': 'not json' })).toBe('styles/theme.css');
    expect(Object.keys(FONTS)).toEqual(['sans', 'serif', 'mono']);
  });
});

describe('the token contract', () => {
  it('requires the same tokens as the core check that refuses changes breaking them', () => {
    expect([...REQUIRED_TOKENS].sort()).toEqual(
      DESIGN_TOKENS.filter((token) => token.required)
        .map((token) => token.name)
        .sort(),
    );
  });

  const USE =
    'body { background: var(--background); color: var(--text); font-family: var(--font-body); } a { color: var(--accent); }';
  const ROOT = '--background: #fff; --text: #111; --accent: #075985; --font-body: serif';
  const cases: Record<string, string> = {
    default: defaultCss,
    'html:root': `html:root { ${ROOT}; } ${USE}`,
    'a selector list': `html, :root { ${ROOT}; } ${USE}`,
    'a bare :root before html:root': `:root { --text: #111; } html:root { ${ROOT}; } ${USE}`,
    'an empty value': `:root { ${ROOT.replace('#075985', '')}; } ${USE}`,
    'a value with nothing after the colon': `:root { ${ROOT.replace(': #075985', ':')}; } ${USE}`,
    'no semicolon on the last declaration': `:root { ${ROOT} } ${USE}`,
    'duplicated declarations': `:root { ${ROOT}; --accent: #c2410c; } ${USE}`,
    'no :root': USE,
  };

  it.each(Object.entries(cases))(
    'agrees with the core check on what the panel can edit: %s',
    (name, css) => {
      const panel = readStyle(css);
      const missing = checkDesignTokens([{ path: 'styles/theme.css', css }]).filter(
        (item) => item.code === 'css.token-missing',
      );
      expect(missing.length === 0).toBe(panel !== null);
      if (name.includes('value')) expect(panel).toBeNull();
      if (panel) expect(Object.fromEntries(readRootTokens(css) ?? [])).toEqual(panel.values);
    },
  );

  it("applies the look a blog's notes suggest, and goes back to the default", () => {
    const dna = {
      basis: 'long' as const,
      theme: 'paper',
      contentWidth: '52rem',
      notes: [{ saw: 'Long reads', chose: 'a serif font' }],
    };
    const [direction] = blogDirections(dna);
    if (!direction) throw new Error('No direction');
    const suggested = applyDirection(defaultCss, direction);
    const style = readStyle(suggested);
    expect(style && hasDirection(style, direction)).toBe(true);
    expect(style?.theme).toBe('paper');
    expect(style?.values['--content-width']).toBe('52rem');
    expect(style && hasLook(style, dna)).toBe(true);
    expect(style && hasLook(style)).toBe(false);
    const back = readStyle(applyDefaultLook(suggested));
    expect(back && hasLook(back)).toBe(true);
    expect(applyDefaultLook(suggested)).toBe(defaultCss);
  });

  it('offers three directions and shows which one the stylesheet has', () => {
    const directions = blogDirections({
      basis: 'code',
      theme: 'classic',
      contentWidth: '52rem',
      notes: [{ saw: 'Code in most posts', chose: 'a wider column' }],
    });
    for (const direction of directions) {
      const style = readStyle(applyDirection(defaultCss, direction));
      expect(directions.map((item) => (style ? hasDirection(style, item) : false))).toEqual(
        directions.map((item) => item === direction),
      );
      expect(style?.values['--content-width']).toBe('52rem');
    }
  });
});

describe('dice and Shuffle all (ADR-037)', () => {
  /** A seeded generator, so every run draws the same sequence. */
  const seeded = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
  const wide = writeStyle(defaultCss, { '--content-width': '52rem' });

  it('keeps only accents that read well as links on the background', () => {
    for (const theme of THEMES) {
      const background = theme.values['--background'] ?? '';
      const safe = safeAccents(background);
      expect(safe.length, theme.key).toBeGreaterThan(1);
      for (const accent of safe)
        expect(contrast(accent.value, background) ?? 0).toBeGreaterThanOrEqual(4.5);
    }
    expect(safeAccents('#ffffff').map((accent) => accent.name)).not.toContain('Sky');
  });

  it('rolls a different value each time, and nothing else', () => {
    const random = seeded(7);
    let css = wide;
    for (let roll = 0; roll < 40; roll += 1) {
      const before = readStyle(css);
      const theme = rollTheme(css, random);
      expect(readStyle(theme)?.theme).not.toBe(before?.theme);
      const font = rollFont(theme, random);
      expect(readStyle(font)?.font).not.toBe(readStyle(theme)?.font);
      const accent = rollAccent(font, random);
      const after = readStyle(accent);
      expect(after?.accent).not.toBe(readStyle(font)?.accent);
      expect(
        contrast(after?.accent ?? '', after?.values['--background'] ?? '') ?? 0,
      ).toBeGreaterThanOrEqual(4.5);
      expect(after?.values['--content-width']).toBe('52rem');
      css = accent;
    }
  });

  it('shuffles to a readable look other than the current one, keeping the width', () => {
    const random = seeded(42);
    let css = wide;
    const seen = new Set<string>();
    for (let shuffle = 0; shuffle < 60; shuffle += 1) {
      const next = shuffleAll(css, random);
      const before = readStyle(css);
      const after = readStyle(next);
      expect(next).not.toBe(css);
      expect([after?.values['--background'], after?.accent, after?.font]).not.toEqual([
        before?.values['--background'],
        before?.accent,
        before?.font,
      ]);
      expect(
        contrast(after?.accent ?? '', after?.values['--background'] ?? '') ?? 0,
      ).toBeGreaterThanOrEqual(4.5);
      expect(after?.values['--content-width']).toBe('52rem');
      expect(checkDesignTokens([{ path: 'styles/theme.css', css: next }])).toEqual(
        checkDesignTokens([{ path: 'styles/theme.css', css: defaultCss }]),
      );
      seen.add(`${after?.theme ?? ''}/${after?.accent ?? ''}/${after?.font ?? ''}`);
      css = next;
    }
    expect(seen.size).toBeGreaterThan(20);
  });
});

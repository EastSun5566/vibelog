import { readFileSync } from 'node:fs';
import { DESIGN_TOKENS } from '@vibelog/core';
import { describe, expect, it } from 'vitest';
import {
  applyAccent,
  applyFont,
  applyMode,
  applyTheme,
  contrast,
  FONTS,
  readStyle,
  REQUIRED_TOKENS,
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
});

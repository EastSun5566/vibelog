import { describe, expect, it } from 'vitest';
import { loadBundledDesign } from '../src/design/defaults.js';
import {
  DESIGN_TOKENS,
  TOKEN_CONTRAST,
  TOKEN_LITERAL_COLOR,
  TOKEN_MISSING,
  TOKEN_UNUSED,
  checkDesignTokens,
} from '../src/security/design-tokens.js';

const ROOT =
  ':root { --background: #ffffff; --text: #1f2328; --accent: #075985; --font-body: Georgia, serif; }';
const USE =
  'body { background: var(--background); color: var(--text); font-family: var(--font-body); } a { color: var(--accent); }';
const check = (css: string, more: { path: string; css: string }[] = []) =>
  checkDesignTokens([{ path: 'styles/theme.css', css }, ...more]);
const codes = (css: string) => check(css).map((item) => item.code);

describe('design token contract', () => {
  it('accepts the default design without a warning', async () => {
    const design = await loadBundledDesign();
    expect(check(design.files['styles/theme.css'] ?? '')).toEqual([]);
  });

  it('accepts tokens that are declared on :root and used', () => {
    expect(check(`${ROOT}\n${USE}`)).toEqual([]);
    // A token used from another token, or with a fallback, is used.
    expect(
      check(
        `${ROOT} :root { --link: var(--accent); } body { background: var(--background, #fff); color: var(--text); font: 1rem var(--font-body); } a { color: var(--link); }`,
      ),
    ).toEqual([]);
  });

  it('reports each required token the first :root rule lacks', () => {
    const found = check(`:root { --text: #111; --accent: #075985; } ${USE}`);
    expect(found.filter((item) => item.code === TOKEN_MISSING)).toEqual([
      expect.objectContaining({ severity: 'warning', path: 'styles/theme.css' }),
      expect.objectContaining({ severity: 'warning', path: 'styles/theme.css' }),
    ]);
    expect(found.map((item) => item.message).join('\n')).toContain('--background');
    expect(found.map((item) => item.message).join('\n')).toContain('--font-body');
    // With no :root at all, every required token is missing.
    expect(codes('body { margin: 0; }')).toEqual(
      DESIGN_TOKENS.filter((token) => token.required).map(() => TOKEN_MISSING),
    );
  });

  it('reads only the first :root rule of the first stylesheet, as the Style panel does', () => {
    expect(codes(`:root { --text: #111; } ${ROOT} ${USE}`)).toContain(TOKEN_MISSING);
    expect(
      check(USE, [{ path: 'styles/extra.css', css: ROOT }]).filter(
        (item) => item.code === TOKEN_MISSING,
      ),
    ).toHaveLength(4);
    // Uses in later stylesheets count.
    expect(check(ROOT, [{ path: 'styles/extra.css', css: USE }])).toEqual([]);
  });

  it('reads the first :root block the way the Style panel does', () => {
    // html:root is the same rule for the panel.
    expect(check(`html${ROOT}\n${USE}`)).toEqual([]);
    // An empty value is no value for the panel.
    expect(codes(`${ROOT.replace('#075985', '')}\n${USE}`)).toContain(TOKEN_MISSING);
  });

  it('reports tokens that nothing uses, ignoring comments', () => {
    const found = check(
      `${ROOT} /* var(--accent) */ body { background: var(--background); color: var(--text); font-family: var(--font-body); } a { color: #075985; }`,
    );
    expect(found.filter((item) => item.code === TOKEN_UNUSED)).toEqual([
      expect.objectContaining({ message: expect.stringContaining('--accent') as string }),
    ]);
  });

  it('points out literal colors outside :root, once per stylesheet', () => {
    const [found, ...rest] = check(
      `${ROOT}\n${USE}\n.card { border: 1px solid #ddd; color: rgb(0 0 0); }\nh1 { color: var(--text, #000); }\n.note { background: var(--surface); --tint: #fff; }`,
    );
    expect(rest).toEqual([]);
    expect(found).toMatchObject({
      code: TOKEN_LITERAL_COLOR,
      severity: 'warning',
      path: 'styles/theme.css',
      line: 3,
    });
    expect(found?.message).toContain('2 declarations');
    expect(found?.message).toContain('.card');
  });

  it('warns when text or links are hard to read on the background', () => {
    const found = check(
      `:root { --background: #ffffff; --text: #bbbbbb; --accent: #dddddd; --font-body: serif; } ${USE}`,
    );
    expect(found.filter((item) => item.code === TOKEN_CONTRAST)).toHaveLength(2);
    // Colors given through other tokens are resolved; undecidable ones are skipped.
    expect(
      codes(
        `:root { --ink: #111111; --background: #ffffff; --text: var(--ink); --accent: color-mix(in srgb, red, blue); --font-body: serif; } ${USE}`,
      ),
    ).toEqual([]);
  });

  it('skips stylesheets it cannot parse', () => {
    expect(() => check('body {')).not.toThrow();
  });
});

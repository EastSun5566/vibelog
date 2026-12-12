import { describe, expect, it } from 'vitest';
import { CODE_BLOCK_CONTRAST, checkCodeBlockContrast } from '../src/security/code-blocks.js';

const check = (css: string) => checkCodeBlockContrast([{ path: 'styles/theme.css', css }]);

describe('code block contrast', () => {
  it('reports a dark background left with the light syntax colors', () => {
    const [found, ...rest] = check('.prose pre { padding: 1rem; background: #172438; }');
    expect(rest).toEqual([]);
    expect(found).toMatchObject({
      severity: 'warning',
      code: CODE_BLOCK_CONTRAST,
      path: 'styles/theme.css',
      line: 1,
    });
    expect(found?.message).toContain('.prose pre');
    expect(found?.message).toContain('color-scheme: dark');
  });

  it('accepts a dark background with the dark syntax colors', () => {
    expect(check('.vibe-code { background: #172438; color-scheme: dark; }')).toEqual([]);
    // Pinned in another rule.
    expect(check('pre { background-color: #111; } .vibe-code { color-scheme: dark; }')).toEqual([]);
  });

  it('applies a color-scheme only to the code blocks it is set for', () => {
    // Pinned for one part of the page: other backgrounds keep the page's scheme.
    expect(
      check('.post .vibe-code { color-scheme: dark; } .sidebar pre { background: #000; }'),
    ).toHaveLength(1);
    expect(check('.post pre { background: #000; } .post pre { color-scheme: dark; }')).toEqual([]);
    expect(
      check('@media (min-width: 40em) { pre { color-scheme: dark; } } pre { background: #000; }'),
    ).toHaveLength(1);
    // Pinned for every code block.
    expect(check('pre.vibe-code { color-scheme: dark; } .post pre { background: #000; }')).toEqual(
      [],
    );
  });

  it('reads hues outside 0 to 360', () => {
    // hsl(-120) is hsl(240): blue, too dark for the light syntax colors.
    expect(check('pre { background: hsl(-120 100% 20%); }')).toHaveLength(1);
    expect(check('pre { background: hsl(-120 100% 95%); }')).toEqual([]);
  });

  it('accepts light backgrounds, and reports them under the dark syntax colors', () => {
    expect(check('.vibe-code { background: #fffaf0; }')).toEqual([]);
    expect(check('pre { background: rgb(246 241 231); }')).toEqual([]);
    expect(check('.vibe-code { background: linen; color-scheme: dark; }')).toHaveLength(1);
  });

  it('resolves colors from :root variables and their fallbacks', () => {
    const css =
      ':root { --code-bg: var(--ink); --ink: hsl(220 40% 15%); } pre code { background: var(--code-bg); }';
    expect(check(css.replace('pre code', '.prose pre code'))).toHaveLength(1);
    expect(check('.vibe-code { background: var(--missing, #0a0a0a); }')).toHaveLength(1);
    // Across stylesheets, in cascade order.
    expect(
      checkCodeBlockContrast([
        { path: 'styles/tokens.css', css: ':root { --surface: #10151f; }' },
        { path: 'styles/theme.css', css: '.vibe-code { background: var(--surface); }' },
      ]),
    ).toMatchObject([{ path: 'styles/theme.css' }]);
  });

  it('stays silent when it cannot decide or the design colors the tokens itself', () => {
    expect(check('.vibe-code { background: var(--unknown); }')).toEqual([]);
    expect(check('.vibe-code { background: linear-gradient(#000, #111); }')).toEqual([]);
    expect(check('.vibe-code { background: rgb(0 0 0 / 50%); }')).toEqual([]);
    expect(check('.vibe-code { background: #000c; }')).toEqual([]);
    expect(check('pre::before { background: #000; }')).toEqual([]);
    expect(check('code { background: #000; }')).toEqual([]);
    expect(
      check('.vibe-code { background: #000; } .vibe-code span { color: #eee !important; }'),
    ).toEqual([]);
    expect(check('@media print { pre { background: #000; } }')).toEqual([]);
  });

  it('judges backgrounds for dark pages against the dark syntax colors', () => {
    expect(
      check('@media (prefers-color-scheme: dark) { .vibe-code { background: #0d1117; } }'),
    ).toEqual([]);
    expect(check(':root[data-theme="dark"] pre { background: #0d1117; }')).toEqual([]);
    expect(
      check('@media (prefers-color-scheme: dark) { .vibe-code { background: #fff; } }'),
    ).toHaveLength(1);
  });
});

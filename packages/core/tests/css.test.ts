import { describe, expect, it } from 'vitest';
import { checkInlineStyle, checkStylesheet } from '../src/security/css.js';

function codes(css: string): string[] {
  return checkStylesheet(css).diagnostics.map((item) => item.code);
}

describe('CSS policy', () => {
  it('accepts expressive layout and typography', () => {
    const result = checkStylesheet(`
      :root { --accent: oklch(60% 0.15 40); --width: clamp(320px, 80vw, 1100px); }
      @layer base { body { font-family: ui-serif, Georgia, serif; } }
      .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); }
      @media (max-width: 768px) { .grid { grid-template-columns: 1fr; } }
      @container (min-width: 400px) { .card { padding: calc(1rem + 2px); } }
      @supports (display: grid) { .x { background: linear-gradient(90deg, var(--accent), transparent); } }
      @keyframes fade { from { opacity: 0 } to { opacity: 1 } }
      @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
      .card:has(> img):is(:hover, :focus-within) { transform: translateY(-2px) rotate(1deg); }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(result.css).toContain('grid-template-columns');
  });

  it('blocks every way to load a resource', () => {
    expect(codes('a { background: url(https://evil.example/x) }')).toContain('css.url-not-allowed');
    expect(codes('a { background: url("https://evil.example/x") }')).toContain(
      'css.url-not-allowed',
    );
    // Browsers decode escapes before recognising url(; the tokenizer does too.
    expect(codes('a { background: u\\72l(https://evil.example/x) }')).toContain(
      'css.raw-value-not-allowed',
    );
    expect(codes('a { background: \\75 rl("https://evil.example/x") }')).toContain(
      'css.function-not-allowed',
    );
    expect(codes('a { background: image-set("x.png" 1x) }')).toContain('css.function-not-allowed');
    expect(codes('a { --bg: url(https://evil.example/x); background: var(--bg) }')).toContain(
      'css.url-not-allowed',
    );
    expect(codes('a { --bg: { } url(https://evil.example/x) }').length).toBeGreaterThan(0);
    expect(codes('@import "https://evil.example/x.css";')).toContain('css.at-rule-not-allowed');
    expect(codes('@\\69mport "https://evil.example/x.css";')).toContain('css.at-rule-not-allowed');
    expect(codes('@font-face { font-family: x; src: local(Arial) }')).toContain(
      'css.at-rule-not-allowed',
    );
    expect(codes('@namespace svg url(http://www.w3.org/2000/svg);')).toContain(
      'css.at-rule-not-allowed',
    );
    expect(codes('a { cursor: src(x) }')).toContain('css.function-not-allowed');
  });

  it('rejects legacy script hooks and broken syntax', () => {
    expect(codes('a { behavior: x }')).toContain('css.property-not-allowed');
    expect(codes('a { -moz-binding: x }')).toContain('css.property-not-allowed');
    expect(codes('a { color: red')).toEqual([]);
    expect(codes('a { color: red; } } }').length).toBeGreaterThan(0);
  });

  it('checks style attributes with the same policy', () => {
    expect(checkInlineStyle('color: red; padding: 1rem').diagnostics).toEqual([]);
    expect(checkInlineStyle('background: url(x)').diagnostics.map((item) => item.code)).toContain(
      'css.url-not-allowed',
    );
  });
});

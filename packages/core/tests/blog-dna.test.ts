import { describe, expect, it } from 'vitest';
import { loadBundledDesign } from '../src/design/defaults.js';
import {
  applyBlogDna,
  applyDirection,
  blogDirections,
  blogDna,
  blogDnaValues,
  THEMES,
  writeRootTokens,
} from '../src/design/style.js';
import { checkDesignTokens } from '../src/security/design-tokens.js';
import type { SourceProfile } from '../src/source/profile.js';

const profile = (overrides: Partial<SourceProfile> = {}): SourceProfile => ({
  postCount: 12,
  tagCount: 4,
  averageLength: 'medium',
  codeUsage: 'some',
  imageUsage: 'some',
  mathUsage: 'none',
  ...overrides,
});
const dna = (overrides: Partial<SourceProfile> = {}) =>
  blogDna({ profile: profile(overrides), language: 'zh-Hant' });

describe('blogDna', () => {
  it('keeps the default look for an average blog', () => {
    expect(dna()).toEqual({ basis: 'default', theme: 'classic', contentWidth: null, notes: [] });
  });

  it('widens the column for code, before anything else', () => {
    expect(dna({ codeUsage: 'frequent', imageUsage: 'frequent', averageLength: 'long' })).toEqual({
      basis: 'code',
      theme: 'classic',
      contentWidth: '52rem',
      notes: [{ saw: 'Code in most posts', chose: 'a sans font and a wider column for code' }],
    });
  });

  it('widens the column for pictures, then chooses Paper for long reads', () => {
    expect(dna({ imageUsage: 'frequent', averageLength: 'long' })).toMatchObject({
      theme: 'classic',
      contentWidth: '52rem',
      notes: [{ saw: 'Images in most posts' }],
    });
    expect(dna({ averageLength: 'long' })).toMatchObject({
      theme: 'paper',
      contentWidth: null,
      notes: [{ saw: 'Long reads' }],
    });
  });

  it('uses only curated themes', () => {
    const keys = new Set(THEMES.map((theme) => theme.key));
    for (const codeUsage of ['none', 'some', 'frequent'] as const)
      for (const imageUsage of ['none', 'some', 'frequent'] as const)
        for (const averageLength of ['short', 'medium', 'long'] as const)
          expect(keys).toContain(dna({ codeUsage, imageUsage, averageLength }).theme);
  });
});

describe('applyBlogDna', () => {
  it('leaves the design as it is when the default look fits', async () => {
    const design = await loadBundledDesign();
    expect(applyBlogDna(design, dna())).toBe(design);
  });

  it('changes only values in the first :root block', async () => {
    const design = await loadBundledDesign();
    const before = design.files['styles/theme.css'] ?? '';
    const after =
      applyBlogDna(design, dna({ averageLength: 'long' })).files['styles/theme.css'] ?? '';
    const rest = (css: string) => css.slice(css.indexOf('}', css.indexOf(':root')));
    expect(rest(after)).toBe(rest(before));
    expect(after).toContain('--background: #fbf8f3;');
    expect(after).toContain('--content-width: 46rem;');
    expect(Object.keys(design.files)).toEqual(
      Object.keys(applyBlogDna(design, dna({ averageLength: 'long' })).files),
    );
  });

  it('keeps the design token contract for every look it can choose', async () => {
    const design = await loadBundledDesign();
    const css = design.files['styles/theme.css'] ?? '';
    const baseline = checkDesignTokens([{ path: 'styles/theme.css', css }]);
    for (const overrides of [
      { codeUsage: 'frequent' as const },
      { imageUsage: 'frequent' as const },
      { averageLength: 'long' as const },
    ]) {
      const next = applyBlogDna(design, dna(overrides)).files['styles/theme.css'] ?? '';
      expect(checkDesignTokens([{ path: 'styles/theme.css', css: next }])).toEqual(baseline);
    }
  });

  it('writes the width with the theme values', () => {
    expect(
      writeRootTokens(':root {\n  --a: 1;\n}\n', blogDnaValues(dna({ codeUsage: 'frequent' }))),
    ).toContain('--content-width: 52rem;');
  });
});

describe('blogDirections', () => {
  const keys = (overrides: Partial<SourceProfile> = {}) =>
    blogDirections(dna(overrides)).map((direction) => direction.key);

  it('offers the suggested look first, then two that differ from it', () => {
    expect(keys({ codeUsage: 'frequent' })).toEqual(['classic', 'terminal', 'paper']);
    expect(keys({ imageUsage: 'frequent' })).toEqual(['classic', 'paper', 'night']);
    expect(keys({ averageLength: 'long' })).toEqual(['paper', 'classic', 'night']);
    expect(keys()).toEqual(['classic', 'paper', 'night']);
    for (const overrides of [
      {},
      { codeUsage: 'frequent' as const },
      { averageLength: 'long' as const },
    ]) {
      const directions = blogDirections(dna(overrides));
      expect(new Set(directions.map((direction) => direction.key)).size).toBe(3);
      expect(directions.map((direction) => direction.suggested)).toEqual([true, false, false]);
    }
  });

  it('keeps the suggested column width in every direction', () => {
    for (const direction of blogDirections(dna({ codeUsage: 'frequent' })))
      expect(direction.contentWidth).toBe('52rem');
  });

  it('names what sets each direction apart', () => {
    expect(blogDirections(dna({ codeUsage: 'frequent' }))).toMatchObject([
      { label: 'Classic', traits: ['Sans', 'Light', 'Cool'] },
      { label: 'Terminal', traits: ['Mono', 'Dark', 'Code-like'] },
      { label: 'Paper', traits: ['Serif', 'Light', 'Warm'] },
    ]);
  });
});

describe('applyDirection', () => {
  it('gives back the default design for Classic at the default width', async () => {
    const design = await loadBundledDesign();
    const [classic] = blogDirections(dna());
    expect(classic && applyDirection(design, classic)).toBe(design);
  });

  it('keeps the design token contract for every direction', async () => {
    const design = await loadBundledDesign();
    const css = design.files['styles/theme.css'] ?? '';
    const baseline = checkDesignTokens([{ path: 'styles/theme.css', css }]);
    for (const overrides of [
      {},
      { codeUsage: 'frequent' as const },
      { averageLength: 'long' as const },
    ])
      for (const direction of blogDirections(dna(overrides))) {
        const next = applyDirection(design, direction).files['styles/theme.css'] ?? '';
        expect(checkDesignTokens([{ path: 'styles/theme.css', css: next }])).toEqual(baseline);
      }
  });
});

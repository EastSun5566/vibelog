import { loadBundledDesign, type SourceProfile } from '@vibelog/core';
import { describe, expect, it } from 'vitest';
import type { BlogRecord } from '../src/database.js';
import { startingDesign } from '../src/v3/runtime.js';

const profile = (overrides: Partial<SourceProfile> = {}): SourceProfile => ({
  postCount: 4,
  tagCount: 1,
  averageLength: 'medium',
  codeUsage: 'none',
  imageUsage: 'none',
  mathUsage: 'none',
  ...overrides,
});
const blog = (overrides: Partial<BlogRecord>) =>
  ({ language: 'en', contentProfile: null, startingLook: null, ...overrides }) as BlogRecord;
const theme = async (overrides: Partial<BlogRecord>) =>
  startingDesign(await loadBundledDesign(), blog(overrides)).files['styles/theme.css'] ?? '';

describe('a new blog’s first design', () => {
  it('starts from the look picked on the preview page, at the width the notes ask for', async () => {
    const css = await theme({
      contentProfile: profile({ codeUsage: 'frequent' }),
      startingLook: 'terminal',
    });
    expect(css).toContain('--background: #0f1411;');
    expect(css).toContain('--content-width: 52rem;');
  });

  it('takes a picked theme even when the notes changed since the preview', async () => {
    const css = await theme({ contentProfile: profile(), startingLook: 'forest' });
    expect(css).toContain('--background: #f6f8f4;');
    expect(css).toContain('--content-width: 46rem;');
  });

  it('falls back to Blog DNA, then the default, without a valid pick', async () => {
    const design = await loadBundledDesign();
    expect(
      await theme({ contentProfile: profile({ averageLength: 'long' }), startingLook: 'nope' }),
    ).toContain('--background: #fbf8f3;');
    expect(startingDesign(design, blog({}))).toBe(design);
    expect(startingDesign(design, blog({ contentProfile: profile() }))).toBe(design);
  });
});

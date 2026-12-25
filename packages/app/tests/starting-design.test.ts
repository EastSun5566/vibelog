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
const blog = (contentProfile: SourceProfile | null) =>
  ({ language: 'en', contentProfile }) as BlogRecord;

describe('a new blog’s first design', () => {
  it('follows Blog DNA, else the default', async () => {
    const design = await loadBundledDesign();
    expect(
      startingDesign(design, blog(profile({ averageLength: 'long' }))).files['styles/theme.css'],
    ).toContain('--background: #fbf8f3;');
    expect(startingDesign(design, blog(null))).toBe(design);
    expect(startingDesign(design, blog(profile()))).toBe(design);
  });
});

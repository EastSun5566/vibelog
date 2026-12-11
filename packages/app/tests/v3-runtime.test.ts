import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLruPostCache,
  createV3Runtime,
  renderedPostBytes,
  type V3RuntimeOptions,
} from '../src/v3/runtime.js';

const post = (characters: number) => ({
  html: 'x'.repeat(characters),
  headings: [],
  syntaxStyles: {},
});

describe('the post cache', () => {
  it('counts every string a rendered post holds, at two bytes a character', () => {
    expect(
      renderedPostBytes({
        html: '<p>x</p>',
        headings: [{ depth: 2, slug: 'a-b', text: 'A b' }],
        syntaxStyles: { 'syntax-style-1': 'color:red' },
      }),
    ).toBe((8 + 3 + 3 + 14 + 9) * 2);
  });

  it('drops the least recently used posts once over its byte budget', async () => {
    const cache = createLruPostCache({ maxBytes: 3_000 });
    await cache.set('a', post(600));
    await cache.set('b', post(600));
    expect(cache.bytes()).toBe(2_400);
    await cache.get('a');
    await cache.set('c', post(600));
    // 3,600 bytes is over the budget: `b` is the least recently used.
    expect(await cache.get('b')).toBeUndefined();
    expect(await cache.get('a')).toBeDefined();
    expect(await cache.get('c')).toBeDefined();
    expect(cache.bytes()).toBe(2_400);
  });

  it('keeps no post larger than the whole budget, and evicts nothing for it', async () => {
    const cache = createLruPostCache({ maxBytes: 3_000 });
    await cache.set('small', post(100));
    await cache.set('huge', post(2_000));
    expect(await cache.get('huge')).toBeUndefined();
    expect(await cache.get('small')).toBeDefined();
    expect(cache.bytes()).toBe(200);
  });

  it('still keeps at most its number of entries, and counts a replaced post once', async () => {
    const cache = createLruPostCache({ maxEntries: 2 });
    await cache.set('a', post(10));
    await cache.set('a', post(20));
    await cache.set('b', post(10));
    await cache.set('c', post(10));
    expect(cache.size()).toBe(2);
    expect(await cache.get('a')).toBeUndefined();
    expect(cache.bytes()).toBe(40);
  });
});

describe('the V3 runtime', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses to render designs unsandboxed in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    // Refused before anything is used, so the options need not be real.
    expect(() =>
      createV3Runtime({ rendererIsolation: 'inline' } as unknown as V3RuntimeOptions),
    ).toThrow('rendererIsolation: inline renders designs unsandboxed; not in production');
  });
});

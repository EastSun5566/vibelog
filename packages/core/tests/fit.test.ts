import { describe, expect, it } from 'vitest';
import { createContentSnapshot, MAX_POSTS_TO_CHECK, postsToCheck } from '../src/content/index.js';

const TEXT = 'A paragraph with ordinary words.';
const contentOf = (posts: Record<string, string>) =>
  createContentSnapshot({
    site: { title: 'T', description: '', language: 'en' },
    author: { name: 'A', bio: '' },
    // Listed newest first, as the blog shows them.
    posts: Object.entries(posts).map(([slug, markdown], index) => ({
      slug,
      title: slug,
      description: '',
      publishedAt: new Date(Date.UTC(2026, 0, 100 - index)).toISOString(),
      updatedAt: null,
      tags: [],
      markdown,
    })),
  });
const slugs = async (posts: Record<string, string>) =>
  postsToCheck(await contentOf(posts)).map((post) => post.title);

describe('postsToCheck (ADR-042)', () => {
  it('picks the newest post and the hardest one of each kind, once each', async () => {
    const line = (length: number) => `const value = '${'x'.repeat(length)}';`;
    const code = (...lengths: number[]) => ['```ts', ...lengths.map(line), '```'].join('\n');
    const posts = {
      newest: TEXT,
      'few-headings': `## One\n\n${TEXT}`,
      headings: Array.from({ length: 9 }, (_, i) => `## Part ${String(i)}\n\n${TEXT}`).join('\n\n'),
      table: '| a | b | c | d | e |\n|---|---|---|---|---|\n| one | two | three | four | five |',
      // One long line is not a pattern; three are.
      'one-line': code(300, 5, 5),
      code: code(90, 90, 90),
      word: `See ${'long'.repeat(12)} here.`,
    };
    const picked = await slugs(posts);
    expect(picked).toEqual(['newest', 'headings', 'table', 'code', 'word']);
    expect(picked).toHaveLength(MAX_POSTS_TO_CHECK);
    expect(postsToCheck(await contentOf(posts))[1]).toEqual({
      path: '/blog/headings/',
      title: 'headings',
    });
  });

  it('does not take a Chinese sentence for a long word, and long cells wrap', async () => {
    const sentence = '這是一個沒有空白的很長的中文句子'.repeat(6);
    expect(await slugs({ newest: TEXT, chinese: sentence, word: 'internationalization' })).toEqual([
      'newest',
      'word',
    ]);
    const table = (...cells: string[]) =>
      `| ${cells.join(' | ')} |\n|${'---|'.repeat(cells.length)}\n| ${cells.join(' | ')} |`;
    expect(
      (
        await slugs({
          newest: TEXT,
          prose: table('a', TEXT.repeat(9)),
          wide: table(...Array<string>(13).fill('x')),
        })
      )[1],
    ).toBe('wide');
  });

  it('has nothing to check in an empty blog, and one post once', async () => {
    expect(await slugs({})).toEqual([]);
    expect(await slugs({ only: `## Heading\n\n${TEXT}` })).toEqual(['only']);
  });
});

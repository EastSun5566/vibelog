// Deterministic synthetic posts for pagination checks and benchmarks. Each post mixes the
// features real posts use: CJK and English prose, headings, a fenced code block, a list,
// and every fifth post a math block.
import type { RawContent, RawPost, Tag } from '../src/content/index.js';

const TAGS: Tag[] = [
  'Design',
  'TypeScript',
  'Writing',
  '數學',
  'Testing',
  'Markdown',
  'Web',
  'Notes',
].map((name) => ({
  name,
  slug: name.toLowerCase(),
}));

function paragraph(index: number, part: number): string {
  return `第 ${String(index)} 篇文章的第 ${String(part)} 段，記錄部落格引擎的測試內容。Paragraph ${String(part)} of post ${String(index)} explains rendering, caching and search with enough words to look like a real article.`;
}

export function syntheticPost(index: number): RawPost {
  const sections: string[] = [];
  for (let part = 1; part <= 4; part++) {
    sections.push(
      `## Section ${String(part)} 段落 ${String(part)}`,
      '',
      paragraph(index, part),
      '',
      paragraph(index, part + 10),
      '',
    );
  }
  sections.push(
    '```ts',
    `export const post${String(index)} = (value: number) => value * ${String(index)};`,
    '```',
    '',
  );
  sections.push('- first item', '- second item with `code`', '- [x] done', '');
  if (index % 5 === 0)
    sections.push(
      '$$',
      `\\sum_{k=1}^{${String(index)}} k = \\frac{${String(index)}(${String(index)}+1)}{2}`,
      '$$',
      '',
    );
  const tags = [TAGS[index % TAGS.length], TAGS[(index * 3 + 1) % TAGS.length]].filter(
    (tag, position, all): tag is Tag =>
      tag !== undefined && all.findIndex((other) => other?.slug === tag.slug) === position,
  );
  return {
    slug: `post-${String(index).padStart(4, '0')}`,
    title: `Synthetic post ${String(index)} 合成文章`,
    description: `Synthetic post number ${String(index)} for engine checks.`,
    publishedAt: new Date(Date.UTC(2024, 0, 1) + index * 86_400_000).toISOString(),
    updatedAt: null,
    tags,
    markdown: sections.join('\n'),
  };
}

/** Replaces a source's posts with `count` synthetic ones, keeping its site and author. */
export function syntheticContent(base: RawContent, count: number): RawContent {
  return { ...base, posts: Array.from({ length: count }, (_, index) => syntheticPost(index + 1)) };
}

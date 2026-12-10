import { z } from 'zod';

const usage = z.enum(['none', 'some', 'frequent']);

/**
 * A cheap summary of the selected posts, stored with each import (`source.json`) and on the blog:
 * how many posts and tags, how long the posts are and how often they use code, images and math.
 */
export const sourceProfileSchema = z
  .object({
    postCount: z.number().int().nonnegative(),
    tagCount: z.number().int().nonnegative(),
    averageLength: z.enum(['short', 'medium', 'long']),
    codeUsage: usage,
    imageUsage: usage,
    mathUsage: usage,
  })
  .strict();

export type SourceProfile = z.infer<typeof sourceProfileSchema>;

function usageOf(count: number, total: number): SourceProfile['codeUsage'] {
  if (count === 0) return 'none';
  return count >= Math.max(2, Math.ceil(total / 2)) ? 'frequent' : 'some';
}

export function createSourceProfile(posts: { content: string; tags?: string[] }[]): SourceProfile {
  const postCount = posts.length;
  const average =
    postCount === 0
      ? 0
      : posts.reduce((sum, post) => sum + post.content.trim().length, 0) / postCount;
  const count = (pattern: RegExp) => posts.filter((post) => pattern.test(post.content)).length;
  return {
    postCount,
    tagCount: new Set(
      posts
        .flatMap((post) => post.tags ?? [])
        .map((tag) => tag.normalize('NFKC').trim().toLocaleLowerCase('und'))
        .filter(Boolean),
    ).size,
    // Source-character thresholds are deterministic and intentionally cheap; upgrade only if editorial data shows poor classification.
    averageLength: average < 1_000 ? 'short' : average < 3_000 ? 'medium' : 'long',
    codeUsage: usageOf(count(/```|~~~|`[^`\n]+`/u), postCount),
    imageUsage: usageOf(count(/!\[[^\]]*\]\([^)]*\)|<img\b/iu), postCount),
    mathUsage: usageOf(count(/\$\$[^$]+\$\$|\\\(|\\\[|(?:^|\s)\$[^$\n]+\$/mu), postCount),
  };
}

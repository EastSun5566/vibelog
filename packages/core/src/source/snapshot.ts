import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { resolvePostDescription } from './description.js';
import { stringifyFrontMatter } from './frontmatter.js';
import { createSourceProfile, sourceProfileSchema, type SourceProfile } from './profile.js';
import { generateSlug, slugify } from './slug.js';
import type { SourceAuthor } from './types.js';

const sourceSnapshotSchema = z
  .object({
    version: z.literal(1),
    site: z
      .object({ title: z.string(), description: z.string(), language: z.string().min(1) })
      .strict(),
    author: z.object({ name: z.string(), bio: z.string() }).strict(),
    contentProfile: sourceProfileSchema,
  })
  .strict();

/** `source.json`: the site, author and profile of one import. */
export type SourceSnapshot = z.infer<typeof sourceSnapshotSchema>;

export function validateSourceSnapshot(input: unknown): SourceSnapshot {
  return structuredClone(sourceSnapshotSchema.parse(input));
}

/**
 * A source snapshot is the frozen import of a writer's posts: `content/blog/<slug>.md` for each
 * selected post, `content/author.md`, and `source.json` with the site, author and content profile.
 */
const postSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  content: z.string(),
  description: z.string().optional(),
  slug: z.string(),
  date: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid post date'),
  tags: z.array(z.string()).optional().default([]),
  updatedAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid post modified date')
    .optional(),
});

function normalizeTagName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

function tagKey(value: string): string {
  return value.toLocaleLowerCase('und');
}

function tagHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

function normalizePostTags(posts: z.infer<typeof postSchema>[]): SourcePostTag[][] {
  const displayNames = new Map<string, string>();
  const postKeys: string[][] = [];
  for (const post of posts) {
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const rawTag of post.tags) {
      const name = normalizeTagName(rawTag);
      if (!name) continue;
      const key = tagKey(name);
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
      if (!displayNames.has(key)) displayNames.set(key, name);
    }
    postKeys.push(keys);
  }

  const keysByBaseSlug = new Map<string, string[]>();
  for (const [key, name] of displayNames) {
    const baseSlug = slugify(name);
    const keys = keysByBaseSlug.get(baseSlug) ?? [];
    keys.push(key);
    keysByBaseSlug.set(baseSlug, keys);
  }
  const tagsByKey = new Map<string, SourcePostTag>();
  for (const [key, name] of displayNames) {
    const baseSlug = slugify(name);
    const collides = (keysByBaseSlug.get(baseSlug)?.length ?? 0) > 1;
    const slug = !baseSlug || collides ? `${baseSlug || 'tag'}-${tagHash(key)}` : baseSlug;
    tagsByKey.set(key, { name, slug });
  }

  return postKeys.map((keys) =>
    keys
      .map((key) => tagsByKey.get(key))
      .filter((tag): tag is SourcePostTag => Boolean(tag))
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-Hant')),
  );
}

export interface SourcePostSummary {
  title: string;
  slug: string;
  description?: string;
  publishedAt: string;
  included: boolean;
  tags: SourcePostTag[];
  updatedAt?: string;
  contentHash?: string;
}
export interface SourcePostTag {
  name: string;
  slug: string;
}
export interface SourceSummary {
  site: { title: string; description: string; language: string };
  author: { name: string; bio: string };
  posts: SourcePostSummary[];
  contentProfile: SourceProfile;
}

interface NormalizedPost extends SourcePostSummary {
  content: string;
  description: string;
  contentHash: string;
}

/** Validates posts, then gives each a unique slug, a description, its tags and the selection. */
function normalizeSourcePosts(
  rawPosts: unknown,
  excludedSlugs: Iterable<string> = [],
): NormalizedPost[] {
  const posts = z.array(postSchema).parse(rawPosts);
  const excluded = new Set(excludedSlugs);
  const usedSlugs = new Set<string>();
  const tagsByPost = normalizePostTags(posts);
  const normalized = posts.map((post, index): NormalizedPost => {
    const title = post.title || 'Untitled';
    const slug = slugify(post.slug) || slugify(post.title) || slugify(post.id) || generateSlug();
    if (usedSlugs.has(slug)) throw new Error(`Duplicate post slug after normalization: ${slug}`);
    usedSlugs.add(slug);
    const publishedAt = new Date(post.date).toISOString();
    let updatedAt: string | undefined;
    if (post.updatedAt) {
      const modified = new Date(post.updatedAt);
      if (modified.getTime() > new Date(publishedAt).getTime()) updatedAt = modified.toISOString();
    }
    return {
      title,
      slug,
      content: post.content,
      description: resolvePostDescription(post.description, post.content, title),
      publishedAt,
      contentHash: createHash('sha256').update(post.content, 'utf8').digest('hex'),
      tags: tagsByPost[index] ?? [],
      ...(updatedAt ? { updatedAt } : {}),
      included: !excluded.has(slug),
    };
  });
  if (!normalized.some((post) => post.included)) throw new Error('No articles selected');
  return normalized;
}

function validateAuthor(author: SourceAuthor): void {
  if (!author.name || typeof author.bio !== 'string')
    throw new Error('Content source returned an invalid author');
}

/** Writes the selected posts and the author profile into a snapshot's `content` directory. */
async function writeSourceContent(
  contentDir: string,
  posts: NormalizedPost[],
  author: SourceAuthor,
): Promise<void> {
  const blogDir = join(contentDir, 'blog');
  await mkdir(blogDir, { recursive: true });
  for (const post of posts) {
    if (!post.included) continue;
    await writeFile(
      join(blogDir, `${post.slug}.md`),
      stringifyFrontMatter(post.content, {
        title: post.title,
        description: post.description,
        date: post.publishedAt,
        slug: post.slug,
        ...(post.updatedAt ? { updatedDate: post.updatedAt } : {}),
        tags: post.tags,
      }),
    );
  }
  await writeFile(
    join(contentDir, 'author.md'),
    stringifyFrontMatter(author.bio, { name: author.name }),
  );
}

/** The post list (newest first), site, author and content profile of an import. */
function summarizeSource(
  site: SourceSummary['site'],
  author: SourceAuthor,
  posts: NormalizedPost[],
): SourceSummary {
  return {
    site,
    author,
    posts: posts
      .map(({ title, slug, description, publishedAt, included, tags, updatedAt, contentHash }) => ({
        title,
        slug,
        description,
        publishedAt,
        included,
        tags,
        contentHash,
        ...(updatedAt ? { updatedAt } : {}),
      }))
      .sort(
        (left, right) =>
          right.publishedAt.localeCompare(left.publishedAt) || left.slug.localeCompare(right.slug),
      ),
    contentProfile: createSourceProfile(
      posts
        .filter((post) => post.included)
        .map((post) => ({ content: post.content, tags: post.tags.map((tag) => tag.name) })),
    ),
  };
}

export interface CreateSourceSnapshotOptions {
  posts: unknown;
  author: SourceAuthor;
  site: { title: string; description?: string; language?: string };
  excludedSlugs?: Iterable<string>;
}

/** Writes a source snapshot of the given posts into `outDir`, which it empties first. */
export async function createSourceSnapshot(
  outDir: string,
  { posts: rawPosts, author, site, excludedSlugs }: CreateSourceSnapshotOptions,
): Promise<{ snapshot: SourceSnapshot; summary: SourceSummary }> {
  const posts = normalizeSourcePosts(rawPosts, excludedSlugs);
  validateAuthor(author);
  const summary = summarizeSource(
    {
      title: site.title,
      description: site.description ?? author.bio,
      language: site.language ?? 'zh-Hant',
    },
    author,
    posts,
  );
  const snapshot = validateSourceSnapshot({
    version: 1,
    site: summary.site,
    author: summary.author,
    contentProfile: summary.contentProfile,
  });
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await writeSourceContent(join(outDir, 'content'), posts, author);
  await writeFile(join(outDir, 'source.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  return { snapshot, summary };
}

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import fs from 'fs-extra';
import { z } from 'zod';
import { resolvePostDescription } from '../description.js';
import { createContentProfile } from '../design/profile.js';
import type { ContentProfile, SourceSnapshotV1 } from '../design/types.js';
import { validateSourceSnapshot } from '../design/validate.js';
import type { Author } from '../types.js';
import { stringifyFrontMatter } from './frontmatter.js';
import { generateSlug, slugify } from './utils.js';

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

function normalizePostTags(posts: z.infer<typeof postSchema>[]): BuildPostTag[][] {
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
  const tagsByKey = new Map<string, BuildPostTag>();
  for (const [key, name] of displayNames) {
    const baseSlug = slugify(name);
    const collides = (keysByBaseSlug.get(baseSlug)?.length ?? 0) > 1;
    const slug = !baseSlug || collides ? `${baseSlug || 'tag'}-${tagHash(key)}` : baseSlug;
    tagsByKey.set(key, { name, slug });
  }

  return postKeys.map((keys) =>
    keys
      .map((key) => tagsByKey.get(key))
      .filter((tag): tag is BuildPostTag => Boolean(tag))
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-Hant')),
  );
}

export interface BuildPostSummary {
  title: string;
  slug: string;
  description?: string;
  publishedAt: string;
  included: boolean;
  tags: BuildPostTag[];
  updatedAt?: string;
  contentHash?: string;
}
export interface BuildPostTag {
  name: string;
  slug: string;
}
export interface BuildContentSummary {
  site: { title: string; description: string; language: string };
  author: { name: string; bio: string };
  posts: BuildPostSummary[];
  contentProfile: ContentProfile;
}

export interface SourcePost extends BuildPostSummary {
  content: string;
  description: string;
  contentHash: string;
}

/** Validates posts, then gives each a unique slug, a description, its tags and the selection. */
export function normalizeSourcePosts(
  rawPosts: unknown,
  excludedSlugs: Iterable<string> = [],
): SourcePost[] {
  const posts = z.array(postSchema).parse(rawPosts);
  const excluded = new Set(excludedSlugs);
  const usedSlugs = new Set<string>();
  const tagsByPost = normalizePostTags(posts);
  const normalized = posts.map((post, index): SourcePost => {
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

export function validateAuthor(author: Author): void {
  if (!author.name || typeof author.bio !== 'string')
    throw new Error('Content source returned an invalid author');
}

/** Writes the selected posts and the author profile into a snapshot's `content` directory. */
export async function writeSourceContent(
  contentDir: string,
  posts: SourcePost[],
  author: Author,
): Promise<void> {
  const blogDir = join(contentDir, 'blog');
  await fs.ensureDir(blogDir);
  for (const post of posts) {
    if (!post.included) continue;
    await fs.writeFile(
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
  await fs.writeFile(
    join(contentDir, 'author.md'),
    stringifyFrontMatter(author.bio, { name: author.name }),
  );
}

/** The post list (newest first), site, author and content profile of an import. */
export function summarizeSource(
  site: BuildContentSummary['site'],
  author: Author,
  posts: SourcePost[],
): BuildContentSummary {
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
    contentProfile: createContentProfile(
      posts
        .filter((post) => post.included)
        .map((post) => ({ content: post.content, tags: post.tags.map((tag) => tag.name) })),
    ),
  };
}

export interface CreateSourceSnapshotOptions {
  posts: unknown;
  author: Author;
  site: { title: string; description?: string; language?: string };
  excludedSlugs?: Iterable<string>;
}

/** Writes a source snapshot of the given posts into `outDir`, which it empties first. */
export async function createSourceSnapshot(
  outDir: string,
  { posts: rawPosts, author, site, excludedSlugs }: CreateSourceSnapshotOptions,
): Promise<{ snapshot: SourceSnapshotV1; summary: BuildContentSummary }> {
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
  await fs.emptyDir(outDir);
  await writeSourceContent(join(outDir, 'content'), posts, author);
  await fs.writeJson(join(outDir, 'source.json'), snapshot, { spaces: 2 });
  return { snapshot, summary };
}

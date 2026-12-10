import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontMatter } from '../source/frontmatter.js';
import { validateSourceSnapshot } from '../source/snapshot.js';
import { z } from 'zod';
import { hashJson, sha256 } from '../shared/hash.js';
import {
  createMarkdownPipeline,
  MARKDOWN_PIPELINE_VERSION,
  syntaxCssOf,
  type MarkdownPipeline,
  type RenderedMarkdown,
} from './markdown.js';
import { markdownTooComplex, unformattedArticle } from './limits.js';
import { htmlToText, readingTimeMinutes } from './text.js';
import type { ContentSnapshot, Post, Tag } from './types.js';

const MAX_POSTS = 5_000;
const MAX_POST_BYTES = 2 * 1024 * 1024;

const tagSchema = z.object({ name: z.string().min(1), slug: z.string().min(1) });
const postFrontMatterSchema = z.object({
  title: z.string(),
  description: z.string(),
  date: z.coerce.date(),
  updatedDate: z.coerce.date().optional(),
  slug: z.string().regex(/^[^/\\?#\s]+$/u, 'Unsafe post slug'),
  tags: z.array(tagSchema).default([]),
});

export interface RawPost {
  slug: string;
  title: string;
  description: string;
  publishedAt: string;
  updatedAt: string | null;
  tags: Tag[];
  markdown: string;
}

export interface RawContent {
  site: ContentSnapshot['site'];
  author: ContentSnapshot['author'];
  posts: RawPost[];
}

/**
 * Reads a frozen source artifact as the app stores it today (`source.json` plus
 * `content/blog/*.md` and `content/author.md`, written by `createSourceSnapshot`).
 */
export async function readSourceArtifact(directory: string): Promise<RawContent> {
  const source = validateSourceSnapshot(
    JSON.parse(await readFile(join(directory, 'source.json'), 'utf8')),
  );
  const blogDirectory = join(directory, 'content', 'blog');
  const names = (await readdir(blogDirectory)).filter((name) => name.endsWith('.md')).sort();
  if (names.length > MAX_POSTS) throw new Error(`More than ${String(MAX_POSTS)} posts`);
  const posts: RawPost[] = [];
  for (const name of names) {
    const file = await readFile(join(blogDirectory, name), 'utf8');
    if (Buffer.byteLength(file) > MAX_POST_BYTES) throw new Error(`Post ${name} is too large`);
    const { data, content } = parseFrontMatter(file);
    const meta = postFrontMatterSchema.parse(data);
    posts.push({
      slug: meta.slug,
      title: meta.title,
      description: meta.description,
      publishedAt: meta.date.toISOString(),
      updatedAt: meta.updatedDate ? meta.updatedDate.toISOString() : null,
      tags: meta.tags,
      markdown: content,
    });
  }
  return { site: source.site, author: source.author, posts };
}

function byNewest(left: { publishedAt: string; slug: string }, right: typeof left): number {
  return right.publishedAt.localeCompare(left.publishedAt) || left.slug.localeCompare(right.slug);
}

/**
 * Markdown results kept between imports, so a re-import only processes posts whose Markdown
 * changed. Keys include `MARKDOWN_PIPELINE_VERSION`. Values are trusted HTML: back this only with
 * storage that designs and users cannot write.
 */
export interface ProcessedPostCache {
  get(key: string): Promise<RenderedMarkdown | undefined>;
  set(key: string, value: RenderedMarkdown): Promise<void>;
}

export function processedPostKey(markdown: string): string {
  return sha256(`${MARKDOWN_PIPELINE_VERSION}\n${markdown}`);
}

/** An unbounded cache in memory; for tests and one-off imports. */
export function createMemoryPostCache(): ProcessedPostCache & { size(): number } {
  const entries = new Map<string, RenderedMarkdown>();
  return {
    get: (key) => Promise.resolve(entries.get(key)),
    set: (key, value) => {
      entries.set(key, value);
      return Promise.resolve();
    },
    size: () => entries.size,
  };
}

export interface CreateSnapshotOptions {
  createdAt?: string;
  cache?: ProcessedPostCache;
  /** Called with how many posts were processed and how many came from the cache. */
  onStats?: (stats: { processed: number; reused: number }) => void;
}

/**
 * Formats one note. A note nested beyond `MARKDOWN_LIMITS`, or one that still exhausts the
 * stack, is kept as escaped text rather than failing the whole import.
 */
async function formatPost(pipeline: MarkdownPipeline, markdown: string): Promise<RenderedMarkdown> {
  const unformatted = { html: unformattedArticle(markdown), headings: [], syntaxStyles: {} };
  if (markdownTooComplex(markdown)) return unformatted;
  try {
    return await pipeline.render(markdown);
  } catch (cause) {
    if (cause instanceof RangeError) return unformatted;
    throw cause;
  }
}

/**
 * Runs the Markdown pipeline once per post and freezes the result. With a cache, unchanged posts
 * are reused; the snapshot is the same either way.
 */
export async function createContentSnapshot(
  raw: RawContent,
  options: CreateSnapshotOptions = {},
): Promise<ContentSnapshot> {
  let pipeline: MarkdownPipeline | undefined;
  const stats = { processed: 0, reused: 0 };
  const renderPost = async (markdown: string): Promise<RenderedMarkdown> => {
    const key = processedPostKey(markdown);
    const cached = await options.cache?.get(key);
    if (cached) {
      stats.reused += 1;
      return cached;
    }
    pipeline ??= await createMarkdownPipeline();
    const rendered = await formatPost(pipeline, markdown);
    stats.processed += 1;
    await options.cache?.set(key, rendered);
    return rendered;
  };

  const seen = new Set<string>();
  const posts: Post[] = [];
  const syntaxStyles = new Map<string, string>();
  for (const post of [...raw.posts].sort(byNewest)) {
    if (seen.has(post.slug)) throw new Error(`Duplicate post slug: ${post.slug}`);
    seen.add(post.slug);
    const rendered = await renderPost(post.markdown);
    for (const [className, style] of Object.entries(rendered.syntaxStyles))
      syntaxStyles.set(className, style);
    const text = htmlToText(rendered.html);
    posts.push({
      id: post.slug,
      slug: post.slug,
      title: post.title,
      description: post.description,
      publishedAt: post.publishedAt,
      updatedAt: post.updatedAt,
      tags: post.tags,
      markdown: post.markdown,
      html: rendered.html,
      text,
      headings: rendered.headings,
      readingTimeMinutes: readingTimeMinutes(text),
      path: `/blog/${post.slug}/`,
    });
  }
  options.onStats?.(stats);
  const tags = new Map<string, Tag>();
  for (const post of posts)
    for (const tag of post.tags) if (!tags.has(tag.slug)) tags.set(tag.slug, tag);
  const body = {
    schemaVersion: 1 as const,
    site: raw.site,
    author: raw.author,
    posts,
    tags: [...tags.values()].sort((left, right) => left.name.localeCompare(right.name, 'zh-Hant')),
    syntaxCss: syntaxCssOf(syntaxStyles),
  };
  return { ...body, id: hashJson(body), createdAt: options.createdAt ?? new Date().toISOString() };
}

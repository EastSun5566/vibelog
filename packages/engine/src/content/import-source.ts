import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { validateSourceSnapshot } from '@vibelog/core';
import { parseFrontMatter } from '@vibelog/core/frontmatter';
import { z } from 'zod';
import { hashJson } from '../shared/hash.js';
import { createMarkdownPipeline } from './markdown.js';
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
 * `content/blog/*.md` and `content/author.md`, written by core's `writeSourceSnapshot`).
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

/** Runs the Markdown pipeline once per post and freezes the result. */
export async function createContentSnapshot(
  raw: RawContent,
  options: { createdAt?: string } = {},
): Promise<ContentSnapshot> {
  const pipeline = await createMarkdownPipeline();
  const seen = new Set<string>();
  const posts: Post[] = [];
  for (const post of [...raw.posts].sort(byNewest)) {
    if (seen.has(post.slug)) throw new Error(`Duplicate post slug: ${post.slug}`);
    seen.add(post.slug);
    const rendered = await pipeline.render(post.markdown);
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
  const tags = new Map<string, Tag>();
  for (const post of posts)
    for (const tag of post.tags) if (!tags.has(tag.slug)) tags.set(tag.slug, tag);
  const body = {
    schemaVersion: 1 as const,
    site: raw.site,
    author: raw.author,
    posts,
    tags: [...tags.values()].sort((left, right) => left.name.localeCompare(right.name, 'zh-Hant')),
    syntaxCss: pipeline.syntaxCss(),
  };
  return { ...body, id: hashJson(body), createdAt: options.createdAt ?? new Date().toISOString() };
}

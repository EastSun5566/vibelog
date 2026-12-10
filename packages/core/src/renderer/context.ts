import type { ContentSnapshot, Post, Tag } from '../content/types.js';
import { archivePath, PAGE_SIZE, tagPath, type SiteRoute } from '../routes/manifest.js';
import { platformText } from '../shared/localization.js';

/** What templates see of a tag. */
export interface TagView {
  name: string;
  slug: string;
  url: string;
  count: number;
}

/** What templates see of a post. Article HTML is not here: `<vibe-post-content>` places it. */
export interface PostView {
  slug: string;
  title: string;
  description: string;
  url: string;
  publishedAt: string;
  updatedAt: string | null;
  tags: TagView[];
  readingTimeMinutes: number;
  headings: { depth: number; slug: string; text: string }[];
}

export interface PageView {
  number: number;
  total: number;
  previousUrl: string | null;
  nextUrl: string | null;
}

export interface TemplateContext {
  /** Global to every template and partial. */
  globals: Record<string, unknown>;
  /** Local to the route template. */
  scope: Record<string, unknown>;
}

function tagCounts(content: ContentSnapshot): Map<string, number> {
  const counts = new Map<string, number>();
  for (const post of content.posts)
    for (const tag of post.tags) counts.set(tag.slug, (counts.get(tag.slug) ?? 0) + 1);
  return counts;
}

function tagView(tag: Tag, counts: Map<string, number>): TagView {
  return {
    name: tag.name,
    slug: tag.slug,
    url: tagPath(tag.slug),
    count: counts.get(tag.slug) ?? 0,
  };
}

function postView(post: Post, counts: Map<string, number>): PostView {
  return {
    slug: post.slug,
    title: post.title,
    description: post.description,
    url: post.path,
    publishedAt: post.publishedAt,
    updatedAt: post.updatedAt,
    tags: post.tags.map((tag) => tagView(tag, counts)),
    readingTimeMinutes: post.readingTimeMinutes,
    headings: post.headings.map(({ depth, slug, text }) => ({ depth, slug, text })),
  };
}

/** Names templates can read. Anything else is an unknown binding. */
export const GLOBAL_NAMES = ['site', 'author', 'nav', 'route', 'tags', 'text'] as const;
export const SCOPE_NAMES: Record<SiteRoute['kind'], readonly string[]> = {
  home: ['posts', 'page'],
  archive: ['posts', 'page'],
  post: ['post', 'newerPost', 'olderPost'],
  tags: [],
  tag: ['tag', 'posts'],
  search: [],
  'not-found': [],
};

/**
 * Plain, JSON-like data for templates: no functions, class instances, database rows or
 * environment. Every key a template may read is present (null when empty), so strict
 * variable checking finds typos without failing on optional fields.
 */
export function createTemplateContext(content: ContentSnapshot, route: SiteRoute): TemplateContext {
  const counts = tagCounts(content);
  const globals = {
    site: { ...content.site },
    author: { ...content.author },
    nav: { home: '/', archive: '/blog/', tags: '/tags/', search: '/search/', rss: '/rss.xml' },
    route: { kind: route.kind, path: route.path },
    tags: content.tags.map((tag) => tagView(tag, counts)),
    text: { ...platformText(content.site.language) },
  };
  let scope: Record<string, unknown> = {};
  switch (route.kind) {
    case 'home':
      scope = {
        posts: content.posts.slice(0, PAGE_SIZE).map((post) => postView(post, counts)),
        page: {
          number: 1,
          total: Math.max(1, Math.ceil(content.posts.length / PAGE_SIZE)),
          previousUrl: null,
          nextUrl: content.posts.length > PAGE_SIZE ? archivePath(2) : null,
        } satisfies PageView,
      };
      break;
    case 'archive': {
      const number = route.pageNumber ?? 1;
      const total = route.totalPages ?? 1;
      scope = {
        posts: content.posts
          .slice((number - 1) * PAGE_SIZE, number * PAGE_SIZE)
          .map((post) => postView(post, counts)),
        page: {
          number,
          total,
          previousUrl: number > 1 ? archivePath(number - 1) : null,
          nextUrl: number < total ? archivePath(number + 1) : null,
        } satisfies PageView,
      };
      break;
    }
    case 'post': {
      const index = content.posts.findIndex((post) => post.slug === route.postSlug);
      const post = content.posts[index];
      if (!post) throw new Error(`Unknown post ${route.postSlug ?? ''}`);
      const newer = content.posts[index - 1];
      const older = content.posts[index + 1];
      scope = {
        post: postView(post, counts),
        newerPost: newer ? postView(newer, counts) : null,
        olderPost: older ? postView(older, counts) : null,
      };
      break;
    }
    case 'tag': {
      const tag = content.tags.find((item) => item.slug === route.tagSlug);
      if (!tag) throw new Error(`Unknown tag ${route.tagSlug ?? ''}`);
      scope = {
        tag: tagView(tag, counts),
        posts: content.posts
          .filter((post) => post.tags.some((item) => item.slug === tag.slug))
          .map((post) => postView(post, counts)),
      };
      break;
    }
    default:
      break;
  }
  return { globals, scope };
}

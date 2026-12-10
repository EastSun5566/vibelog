import type { ContentSnapshot } from '../content/types.js';
import { createTemplateContext } from '../renderer/context.js';
import { createRouteManifest, findRoute, type RouteKind } from '../routes/manifest.js';

/** What the content looks like, so a design can fit it without reading every post. */
export interface ContentProfile {
  site: ContentSnapshot['site'];
  author: ContentSnapshot['author'];
  posts: number;
  tags: { name: string; slug: string; count: number }[];
  titleLength: { shortest: number; median: number; longest: number };
  /** Share of posts that contain each feature. */
  features: {
    code: number;
    math: number;
    images: number;
    tables: number;
    blockquotes: number;
    cjkText: number;
  };
  readingTimeMinutes: { median: number; longest: number };
  newestPublishedAt: string | null;
  oldestPublishedAt: string | null;
  /** A few real routes to look at, one of each kind where the blog has one. */
  sampleRoutes: Partial<Record<RouteKind, string>>;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? (sorted[Math.floor(sorted.length / 2)] ?? 0) : 0;
};
const share = (count: number, total: number) =>
  total ? Math.round((count / total) * 100) / 100 : 0;
const CJK = /[぀-ヿ㐀-鿿가-힯]/u;

export function contentProfile(content: ContentSnapshot): ContentProfile {
  const { posts } = content;
  const count = (test: (html: string, text: string) => boolean) =>
    share(posts.filter((post) => test(post.html, post.text)).length, posts.length);
  const tagCounts = new Map<string, number>();
  for (const post of posts)
    for (const tag of post.tags) tagCounts.set(tag.slug, (tagCounts.get(tag.slug) ?? 0) + 1);
  const titles = posts.map((post) => Array.from(post.title).length);
  const sampleRoutes: ContentProfile['sampleRoutes'] = {};
  for (const route of createRouteManifest(content).routes) sampleRoutes[route.kind] ??= route.path;
  // A long post shows more of the article styles than the newest one may.
  const longest = [...posts].sort((a, b) => b.text.length - a.text.length)[0];
  if (longest) sampleRoutes.post = longest.path;
  return {
    site: content.site,
    author: content.author,
    posts: posts.length,
    tags: content.tags
      .map((tag) => ({ name: tag.name, slug: tag.slug, count: tagCounts.get(tag.slug) ?? 0 }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 30),
    titleLength: {
      shortest: titles.length ? Math.min(...titles) : 0,
      median: median(titles),
      longest: titles.length ? Math.max(...titles) : 0,
    },
    features: {
      code: count((html) => html.includes('<pre')),
      math: count((html) => html.includes('<math')),
      images: count((html) => html.includes('<img')),
      tables: count((html) => html.includes('<table')),
      blockquotes: count((html) => html.includes('<blockquote')),
      cjkText: count((_, text) => CJK.test(text)),
    },
    readingTimeMinutes: {
      median: median(posts.map((post) => post.readingTimeMinutes)),
      longest: Math.max(0, ...posts.map((post) => post.readingTimeMinutes)),
    },
    newestPublishedAt: posts[0]?.publishedAt ?? null,
    oldestPublishedAt: posts.at(-1)?.publishedAt ?? null,
    sampleRoutes,
  };
}

/**
 * The exact variables a route's template receives, with long lists cut to a few items so the
 * result stays small. Null when the path is not a page of the blog.
 */
export function routeContext(
  content: ContentSnapshot,
  path: string,
): { kind: RouteKind; path: string; template: Record<string, unknown> } | null {
  const route = findRoute(createRouteManifest(content), path.split(/[?#]/u)[0] ?? '');
  if (!route) return null;
  const { globals, scope } = createTemplateContext(content, route);
  const trim = (value: unknown, key: string): unknown => {
    if (!Array.isArray(value) || value.length <= 3) return value;
    const items = value as unknown[];
    return [...items.slice(0, 3), `… ${String(items.length - 3)} more ${key}`];
  };
  const template: Record<string, unknown> = {};
  for (const [key, value] of Object.entries({ ...globals, ...scope }))
    template[key] = trim(value, key);
  return { kind: route.kind, path: route.path, template };
}

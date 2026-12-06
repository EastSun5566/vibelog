import type { ContentSnapshot, Post } from '../content/types.js';
import type { SiteRoute } from '../routes/manifest.js';
import { escapeHtml } from '../shared/escape.js';
import { platformText } from '../shared/localization.js';
import { PLATFORM_CSS_PATH, SEARCH_ASSETS, SYNTAX_CSS_PATH } from './platform-css.js';

export type RenderMode = 'preview' | 'production';

export interface HeadInput {
  content: ContentSnapshot;
  route: SiteRoute;
  post: Post | null;
  siteUrl: string;
  mode: RenderMode;
  themeCssPath: string;
  search: boolean;
}

export function pageTitle(content: ContentSnapshot, route: SiteRoute, post: Post | null): string {
  const text = platformText(content.site.language);
  const site = content.site.title;
  switch (route.kind) {
    case 'home':
      return site;
    case 'post':
      return `${post?.title ?? ''} · ${site}`;
    case 'archive':
      return (route.pageNumber ?? 1) > 1
        ? `${text.allPosts} · ${String(route.pageNumber ?? 1)} · ${site}`
        : `${text.allPosts} · ${site}`;
    case 'tags':
      return `${text.tags} · ${site}`;
    case 'tag': {
      const tag = content.tags.find((item) => item.slug === route.tagSlug);
      return `${tag?.name ?? ''} · ${site}`;
    }
    case 'search':
      return `${text.search} · ${site}`;
    case 'not-found':
      return `${text.notFoundTitle} · ${site}`;
  }
}

/** JSON for a script element: `<` is escaped, so the data cannot end the element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</gu, '\\u003c')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}

/**
 * The document head is the platform's: title, canonical URL, social metadata, feeds, styles
 * and scripts. A design cannot add to it or change it.
 */
export function renderHead(input: HeadInput): string {
  const { content, route, post, siteUrl, mode } = input;
  const title = pageTitle(content, route, post);
  // An empty post description falls back to the site's, as in V2.
  const description = post && post.description !== '' ? post.description : content.site.description;
  const canonical = new URL(route.path, siteUrl).href;
  const robots =
    mode === 'preview'
      ? 'noindex, nofollow'
      : route.kind === 'search' || route.kind === 'not-found'
        ? 'noindex, follow'
        : null;
  const lines = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    ...(robots ? [`<meta name="robots" content="${robots}">`] : []),
    ...(route.kind === 'not-found'
      ? []
      : [`<link rel="canonical" href="${escapeHtml(canonical)}">`]),
    `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(content.site.title)}" href="/rss.xml">`,
    '<link rel="sitemap" href="/sitemap-index.xml">',
    `<meta property="og:type" content="${post ? 'article' : 'website'}">`,
    `<meta property="og:site_name" content="${escapeHtml(content.site.title)}">`,
    `<meta property="og:title" content="${escapeHtml(post?.title ?? title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(canonical)}">`,
    '<meta name="twitter:card" content="summary">',
    `<meta name="twitter:title" content="${escapeHtml(post?.title ?? title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(description)}">`,
  ];
  if (post) {
    lines.push(
      `<meta property="article:published_time" content="${escapeHtml(post.publishedAt)}">`,
      ...(post.updatedAt
        ? [`<meta property="article:modified_time" content="${escapeHtml(post.updatedAt)}">`]
        : []),
      `<link rel="alternate" type="text/markdown" href="${escapeHtml(`${post.path}index.md`)}">`,
      `<script type="application/ld+json">${scriptJson({
        '@context': 'https://schema.org',
        '@type': 'BlogPosting',
        headline: post.title,
        description: post.description,
        datePublished: post.publishedAt,
        ...(post.updatedAt ? { dateModified: post.updatedAt } : {}),
        author: { '@type': 'Person', name: content.author.name },
        mainEntityOfPage: canonical,
        keywords: post.tags.map((tag) => tag.name).join(', ') || undefined,
      })}</script>`,
    );
  }
  lines.push(
    `<link rel="stylesheet" href="${PLATFORM_CSS_PATH}">`,
    `<link rel="stylesheet" href="${SYNTAX_CSS_PATH}">`,
    `<link rel="stylesheet" href="${escapeHtml(input.themeCssPath)}">`,
  );
  if (input.search)
    lines.push(
      `<link rel="stylesheet" href="${SEARCH_ASSETS.stylesheet}">`,
      `<script type="module" src="${SEARCH_ASSETS.script}"></script>`,
    );
  return lines.join('\n');
}

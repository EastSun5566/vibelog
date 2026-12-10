import type { ContentSnapshot, Post } from '../content/types.js';
import { routeOutputPath, type SiteRoute } from '../routes/manifest.js';
import { escapeXml } from '../shared/escape.js';

function absolute(path: string, siteUrl: string): string {
  return new URL(path, siteUrl).href;
}

/** RSS 2.0 from the content snapshot alone; the same shape as V2's @astrojs/rss output. */
export function renderRss(content: ContentSnapshot, siteUrl: string): string {
  const items = content.posts
    .map((post) => {
      const link = absolute(post.path, siteUrl);
      return [
        '<item>',
        `<title>${escapeXml(post.title)}</title>`,
        `<link>${escapeXml(link)}</link>`,
        `<guid isPermaLink="true">${escapeXml(link)}</guid>`,
        `<description>${escapeXml(post.description)}</description>`,
        `<pubDate>${new Date(post.publishedAt).toUTCString()}</pubDate>`,
        ...post.tags.map((tag) => `<category>${escapeXml(tag.name)}</category>`),
        '</item>',
      ].join('');
    })
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>' +
    `<title>${escapeXml(content.site.title)}</title>` +
    `<description>${escapeXml(content.site.description)}</description>` +
    `<link>${escapeXml(absolute('/', siteUrl))}</link>` +
    `<language>${escapeXml(content.site.language)}</language>` +
    `${items}</channel></rss>`
  );
}

/** Routes listed in the sitemap: everything but search and the 404 page, as in V2. */
export function sitemapRoutes(routes: readonly SiteRoute[]): SiteRoute[] {
  return routes.filter((route) => route.kind !== 'search' && route.kind !== 'not-found');
}

const SITEMAP_LIMIT = 45_000;

/** `sitemap-index.xml` and `sitemap-N.xml`, the file names V2 published. */
export function renderSitemaps(routes: readonly SiteRoute[], siteUrl: string): Map<string, string> {
  const files = new Map<string, string>();
  const listed = sitemapRoutes(routes);
  const chunks: SiteRoute[][] = [];
  for (let index = 0; index < listed.length; index += SITEMAP_LIMIT)
    chunks.push(listed.slice(index, index + SITEMAP_LIMIT));
  if (!chunks.length) chunks.push([]);
  chunks.forEach((chunk, index) => {
    files.set(
      `sitemap-${String(index)}.xml`,
      '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        chunk
          .map((route) => `<url><loc>${escapeXml(absolute(route.path, siteUrl))}</loc></url>`)
          .join('') +
        '</urlset>',
    );
  });
  files.set(
    'sitemap-index.xml',
    '<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      chunks
        .map(
          (_, index) =>
            `<sitemap><loc>${escapeXml(absolute(`/sitemap-${String(index)}.xml`, siteUrl))}</loc></sitemap>`,
        )
        .join('') +
      '</sitemapindex>',
  );
  return files;
}

export function renderRobots(siteUrl: string): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${absolute('/sitemap-index.xml', siteUrl)}\n`;
}

/** Plain Markdown text for llms.txt lists, escaped as V2 did. */
function markdownText(value: string): string {
  return value
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[\\[\]()*_`#<>]/gu, '\\$&');
}

export function renderLlmsTxt(content: ContentSnapshot, siteUrl: string): string {
  const lines = [
    `# ${markdownText(content.site.title)}`,
    '',
    ...(content.site.description ? [`> ${markdownText(content.site.description)}`, ''] : []),
    '## Posts',
    '',
    ...content.posts.map(
      (post) =>
        `- [${markdownText(post.title)}](${absolute(`${post.path}index.md`, siteUrl)}): ${markdownText(post.description)}`,
    ),
    '',
  ];
  return lines.join('\n');
}

/** `/blog/<slug>/index.md`: the post's Markdown with a short header, as in V2. */
export function renderMarkdownExport(post: Post, siteUrl: string): string {
  const updated =
    post.updatedAt && post.updatedAt > post.publishedAt ? post.updatedAt.slice(0, 10) : null;
  const lines = [
    `# ${markdownText(post.title)}`,
    '',
    `Published: ${post.publishedAt.slice(0, 10)}`,
    ...(updated ? [`Updated: ${updated}`] : []),
    `Canonical: ${absolute(post.path, siteUrl)}`,
    '',
  ];
  // V2 served Astro's entry body, which is the Markdown after frontmatter, trimmed.
  return `${lines.join('\n')}\n${post.markdown.trim()}`;
}

export function markdownExportPath(post: Post): string {
  return `${routeOutputPath({ kind: 'post', path: post.path }).replace(/index\.html$/u, '')}index.md`;
}

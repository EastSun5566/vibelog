import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from 'parse5';
import type { ContentSnapshot } from '../content/types.js';
import { CONTENT_SECURITY_POLICY } from '../renderer/head.js';
import { PLATFORM_CSS_PATH, SEARCH_ASSETS, SYNTAX_CSS_PATH } from '../renderer/platform-css.js';
import { routeOutputPath, type SiteRoute } from '../routes/manifest.js';
import { checkDocument } from '../security/document.js';
import { isElement, type Element, type ParentNode } from '../security/html.js';
import { error, warning, type Diagnostic } from '../shared/diagnostics.js';
import { findHidingRules, type ElementInfo } from './css-visibility.js';
import { markdownExportPath, renderSitemaps } from './feeds.js';

export interface ReleaseFile {
  /** Relative path inside the release, with `/` separators, e.g. `blog/hello/index.html`. */
  path: string;
  bytes: number;
  sha256: string;
  contentType: string;
}

/** What a release contains; recorded with the release so it can be verified after upload. */
export interface ReleaseManifest {
  files: ReleaseFile[];
  totalBytes: number;
}

export const RELEASE_LIMITS = {
  maxFiles: 100_000,
  maxFileBytes: 32 * 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
} as const;

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json',
  xml: 'application/xml; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
};

/** The same types the app's S3 artifact store sets. */
export function releaseContentType(path: string): string {
  return CONTENT_TYPES[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

/**
 * Lists a built release: every regular file with its size and hash. Anything else (a symlink, a
 * device, a socket) is an error, so nothing in a release can point outside it.
 */
export async function scanRelease(
  root: string,
): Promise<{ manifest: ReleaseManifest; diagnostics: Diagnostic[] }> {
  const base = resolve(root);
  const files: ReleaseFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      const stat = await lstat(absolute);
      if (stat.isDirectory()) await walk(absolute, path);
      else if (stat.isFile())
        files.push({
          path,
          bytes: stat.size,
          sha256: createHash('sha256')
            .update(await readFile(absolute))
            .digest('hex'),
          contentType: releaseContentType(path),
        });
      else
        diagnostics.push(error('release.not-a-file', 'Only regular files may be released', path));
    }
  };
  await walk(base, '');
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return {
    manifest: { files, totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) },
    diagnostics,
  };
}

export interface ReleaseExpectation {
  content: ContentSnapshot;
  routes: readonly SiteRoute[];
  /** The design's stylesheet, e.g. `assets/theme-abc.css`. */
  designCssPath: string;
  /** Whether a Pagefind index is part of the release. */
  search: boolean;
}

/** The release path a site-relative URL is served from, or null for other URLs. */
function sitePath(url: string): string | null {
  if (!url.startsWith('/') || url.startsWith('//')) return null;
  let path = url.split(/[?#]/u)[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    return path;
  }
  path = path.slice(1);
  if (path === '' || path.endsWith('/')) return `${path}index.html`;
  return path;
}

interface PageFacts {
  links: { url: string; inArticle: boolean; asset: boolean }[];
  articles: number;
  /** From `<html>` to the article, when the page has one. */
  articleChain: ElementInfo[] | null;
  searchChain: ElementInfo[] | null;
}

function elementInfo(element: Element): ElementInfo {
  const value = (name: string) => element.attrs.find((item) => item.name === name)?.value;
  return {
    tag: element.tagName,
    id: value('id') ?? null,
    classes: (value('class') ?? '').split(/\s+/u).filter(Boolean),
  };
}

function pageFacts(html: string): PageFacts {
  const facts: PageFacts = { links: [], articles: 0, articleChain: null, searchChain: null };
  const visit = (node: ParentNode, chain: ElementInfo[], inArticle: boolean) => {
    for (const child of node.childNodes) {
      if (!isElement(child)) continue;
      const info = elementInfo(child);
      const path = [...chain, info];
      const article = info.classes.includes('vibe-post-content');
      if (article) {
        facts.articles += 1;
        facts.articleChain ??= path;
      }
      if (info.classes.includes('vibe-search')) facts.searchChain ??= path;
      const attribute = (name: string) => child.attrs.find((item) => item.name === name)?.value;
      const href = attribute('href');
      const src = attribute('src');
      if (child.tagName === 'a' && href) facts.links.push({ url: href, inArticle, asset: false });
      if (child.tagName === 'link' && href)
        facts.links.push({ url: href, inArticle, asset: attribute('rel') === 'stylesheet' });
      if (src) facts.links.push({ url: src, inArticle, asset: true });
      visit(child, path, inArticle || article);
    }
  };
  visit(parse(html), [], false);
  return facts;
}

/**
 * Checks a built release before it is uploaded. Errors block publishing; warnings do not.
 *
 * - Every route, feed, sitemap, Markdown export and platform asset is present, and nothing else
 *   is, apart from the Pagefind index.
 * - Every page passes the final document check again, as written to disk.
 * - Every post page has exactly one article (`vibe-post-content`).
 * - Site links and assets resolve to files in the release. A broken link inside an article is a
 *   warning: posts are the writer's content. Anywhere else it is an error.
 * - The design's CSS does not hide the article or the search box (a static approximation).
 * - The release stays within `RELEASE_LIMITS`.
 */
export async function validateRelease(
  root: string,
  manifest: ReleaseManifest,
  expectation: ReleaseExpectation,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const present = new Set(manifest.files.map((file) => file.path));

  if (manifest.files.length > RELEASE_LIMITS.maxFiles)
    diagnostics.push(
      error('release.too-many-files', `More than ${String(RELEASE_LIMITS.maxFiles)} files`),
    );
  if (manifest.totalBytes > RELEASE_LIMITS.maxTotalBytes)
    diagnostics.push(error('release.too-large', 'The release is larger than the limit'));
  for (const file of manifest.files)
    if (file.bytes > RELEASE_LIMITS.maxFileBytes)
      diagnostics.push(
        error('release.file-too-large', 'The file is larger than the limit', file.path),
      );

  const { content, routes } = expectation;
  const expected = new Set<string>([
    ...routes.map(routeOutputPath),
    'rss.xml',
    ...renderSitemaps(routes, 'https://example.invalid').keys(),
    'robots.txt',
    'llms.txt',
    ...content.posts.map(markdownExportPath),
    PLATFORM_CSS_PATH.slice(1),
    SYNTAX_CSS_PATH.slice(1),
    expectation.designCssPath.replace(/^\//u, ''),
  ]);
  if (expectation.search)
    for (const path of [
      SEARCH_ASSETS.script,
      SEARCH_ASSETS.stylesheet,
      '/pagefind/pagefind-entry.json',
    ])
      expected.add(path.slice(1));
  for (const path of expected)
    if (!present.has(path))
      diagnostics.push(error('release.missing-file', 'An expected file is missing', path));
  for (const path of present)
    if (!expected.has(path) && !(expectation.search && path.startsWith('pagefind/')))
      diagnostics.push(
        error('release.unexpected-file', 'The release has a file it should not', path),
      );

  const stylesheets = new Set(
    [...present].filter((path) => path.endsWith('.css')).map((path) => `/${path}`),
  );
  const scripts = new Set(expectation.search ? [SEARCH_ASSETS.script] : []);
  const postPaths = new Set(
    routes.filter((route) => route.kind === 'post').map((route) => routeOutputPath(route)),
  );
  let articleChain: ElementInfo[] | null = null;
  let searchChain: ElementInfo[] | null = null;
  const brokenInArticles = new Set<string>();

  for (const path of [...present].filter((item) => item.endsWith('.html')).sort()) {
    const html = await readFile(join(root, path), 'utf8');
    for (const item of checkDocument(html, {
      scripts,
      stylesheets,
      contentSecurityPolicy: CONTENT_SECURITY_POLICY,
    }))
      diagnostics.push({ ...item, path });
    const facts = pageFacts(html);
    if (postPaths.has(path) && facts.articles !== 1)
      diagnostics.push(
        error(
          'release.missing-article',
          `A post page needs exactly one vibe-post-content, found ${String(facts.articles)}`,
          path,
        ),
      );
    if (postPaths.has(path)) articleChain ??= facts.articleChain;
    searchChain ??= facts.searchChain;
    for (const link of facts.links) {
      const target = sitePath(link.url);
      if (target === null || present.has(target) || present.has(`${target}/index.html`)) continue;
      if (link.inArticle) brokenInArticles.add(`${path} → ${link.url}`);
      else
        diagnostics.push(
          error(
            link.asset ? 'release.missing-asset' : 'release.broken-link',
            `${link.url} does not exist in the release`,
            path,
          ),
        );
    }
  }
  if (brokenInArticles.size)
    diagnostics.push(
      warning(
        'release.broken-article-link',
        `${String(brokenInArticles.size)} link(s) in posts point to pages that do not exist, e.g. ${[...brokenInArticles][0] ?? ''}`,
      ),
    );

  const cssPath = expectation.designCssPath.replace(/^\//u, '');
  if (present.has(cssPath)) {
    const css = await readFile(join(root, cssPath), 'utf8');
    for (const [chain, what] of [
      [articleChain, 'the article'],
      [searchChain, 'the search box'],
    ] as const) {
      if (!chain) continue;
      for (const rule of findHidingRules(css, chain))
        diagnostics.push(
          error(
            'release.content-hidden',
            `\`${rule.selector} { ${rule.declaration} }\` hides ${what}`,
            cssPath,
            { line: rule.line, column: rule.column },
          ),
        );
    }
  }
  return diagnostics;
}

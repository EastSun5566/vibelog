import type { ContentSnapshot } from '../content/types.js';

export type RouteKind = 'home' | 'post' | 'archive' | 'tags' | 'tag' | 'search' | 'not-found';

/** Posts per archive page and on the home page; the same as V2. */
export const PAGE_SIZE = 10;

export interface SiteRoute {
  kind: RouteKind;
  /** Site-relative URL path, e.g. `/blog/2/` or `/404.html`. */
  path: string;
  postSlug?: string;
  tagSlug?: string;
  pageNumber?: number;
  totalPages?: number;
}

export interface RouteManifest {
  routes: SiteRoute[];
}

export function archivePath(pageNumber: number): string {
  return pageNumber === 1 ? '/blog/' : `/blog/${String(pageNumber)}/`;
}

export function tagPath(slug: string): string {
  return `/tags/${slug}/`;
}

/** Every public URL of a site. Designs cannot add, remove or rename routes. */
export function createRouteManifest(content: ContentSnapshot): RouteManifest {
  const totalPages = Math.max(1, Math.ceil(content.posts.length / PAGE_SIZE));
  const routes: SiteRoute[] = [{ kind: 'home', path: '/' }];
  for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1)
    routes.push({ kind: 'archive', path: archivePath(pageNumber), pageNumber, totalPages });
  for (const post of content.posts)
    routes.push({ kind: 'post', path: post.path, postSlug: post.slug });
  routes.push({ kind: 'tags', path: '/tags/' });
  for (const tag of content.tags)
    routes.push({ kind: 'tag', path: tagPath(tag.slug), tagSlug: tag.slug });
  routes.push({ kind: 'search', path: '/search/' }, { kind: 'not-found', path: '/404.html' });
  return { routes };
}

/** Finds the route for a request path; `/blog/2` and `/blog/2/` are the same route. */
export function findRoute(manifest: RouteManifest, path: string): SiteRoute | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  const normalized = decoded.endsWith('/') || decoded.endsWith('.html') ? decoded : `${decoded}/`;
  return manifest.routes.find(
    (route) => route.path === normalized || (route.path === '/' && normalized === '/index.html'),
  );
}

/** The file a route is written to in a release, e.g. `blog/hello/index.html`. */
export function routeOutputPath(route: SiteRoute): string {
  if (route.path.endsWith('.html')) return route.path.slice(1);
  return `${route.path.slice(1)}index.html`;
}

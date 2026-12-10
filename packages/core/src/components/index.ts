import type { ContentSnapshot, Post } from '../content/types.js';
import {
  archivePath,
  PAGE_SIZE,
  tagPath,
  type RouteKind,
  type SiteRoute,
} from '../routes/manifest.js';
import { escapeHtml } from '../shared/escape.js';
import { platformText, type PlatformText } from '../shared/localization.js';

export interface ComponentContext {
  content: ContentSnapshot;
  route: SiteRoute;
  post: Post | null;
  text: PlatformText;
}

/** Scripts and styles a component needs; the renderer adds each once, from trusted files. */
export type TrustedAsset = 'search';

export interface ComponentDefinition {
  name: string;
  /** Routes the component may appear on; `null` means every route. */
  routes: readonly RouteKind[] | null;
  /** Whether a route of these kinds must contain the component exactly once. */
  requiredOn?: readonly RouteKind[];
  /** Trusted HTML. Every value from content is escaped here. */
  render(context: ComponentContext, className: string): string;
  assets?: readonly TrustedAsset[];
}

function classes(base: string, extra: string): string {
  return escapeHtml(extra ? `${base} ${extra}` : base);
}

const postContent: ComponentDefinition = {
  name: 'vibe-post-content',
  routes: ['post'],
  requiredOn: ['post'],
  // Trusted pipeline output, never touched by the design.
  render: ({ post }, className) =>
    post ? `<div class="${classes('vibe-post-content prose', className)}">${post.html}</div>` : '',
};

const toc: ComponentDefinition = {
  name: 'vibe-toc',
  routes: ['post'],
  render({ post, text }, className) {
    const headings =
      post?.headings.filter((heading) => heading.depth === 2 || heading.depth === 3) ?? [];
    if (!headings.length) return '';
    const items = headings
      .map(
        (heading) =>
          `<li class="depth-${String(heading.depth)}"><a href="#${escapeHtml(encodeURIComponent(heading.slug))}">${escapeHtml(heading.text)}</a></li>`,
      )
      .join('');
    return `<nav class="${classes('vibe-toc', className)}" aria-label="${escapeHtml(text.tableOfContents)}"><ol>${items}</ol></nav>`;
  },
};

function pageLinks(
  previous: string | null,
  next: string | null,
  label: string,
  text: PlatformText,
  className: string,
): string {
  if (!previous && !next) return '';
  const link = (href: string | null, rel: string, title: string) =>
    href ? `<a href="${escapeHtml(href)}" rel="${rel}">${escapeHtml(title)}</a>` : '';
  return `<nav class="${classes('vibe-pagination', className)}" aria-label="${escapeHtml(label)}">${link(previous, 'prev', text.previousPage)}${link(next, 'next', text.nextPage)}</nav>`;
}

const pagination: ComponentDefinition = {
  name: 'vibe-pagination',
  routes: ['home', 'archive'],
  render({ content, route, text }, className) {
    const total = Math.max(1, Math.ceil(content.posts.length / PAGE_SIZE));
    if (route.kind === 'home')
      return total > 1
        ? `<nav class="${classes('vibe-pagination', className)}" aria-label="${escapeHtml(text.pagination)}"><a href="${archivePath(1)}">${escapeHtml(text.allPosts)}</a></nav>`
        : '';
    const number = route.pageNumber ?? 1;
    return pageLinks(
      number > 1 ? archivePath(number - 1) : null,
      number < total ? archivePath(number + 1) : null,
      text.pagination,
      text,
      className,
    );
  },
};

const postNavigation: ComponentDefinition = {
  name: 'vibe-post-navigation',
  routes: ['post'],
  render({ content, post, text }, className) {
    if (!post) return '';
    const index = content.posts.findIndex((item) => item.slug === post.slug);
    const newer = content.posts[index - 1];
    const older = content.posts[index + 1];
    const link = (item: Post | undefined, rel: string, label: string) =>
      item
        ? `<a href="${escapeHtml(item.path)}" rel="${rel}"><span>${escapeHtml(label)}</span> ${escapeHtml(item.title)}</a>`
        : '';
    if (!newer && !older) return '';
    return `<nav class="${classes('vibe-post-navigation', className)}" aria-label="${escapeHtml(text.postNavigation)}">${link(newer, 'prev', text.newerPost)}${link(older, 'next', text.olderPost)}</nav>`;
  },
};

const tagList: ComponentDefinition = {
  name: 'vibe-tag-list',
  routes: null,
  render({ content, post, text }, className) {
    const tags = post ? post.tags : content.tags;
    if (!tags.length) return '';
    const items = tags
      .map(
        (tag) =>
          `<li><a href="${escapeHtml(tagPath(tag.slug))}" rel="tag">${escapeHtml(tag.name)}</a></li>`,
      )
      .join('');
    return `<ul class="${classes('vibe-tag-list', className)}" aria-label="${escapeHtml(post ? text.postTags : text.tags)}">${items}</ul>`;
  },
};

/**
 * Pagefind's UI picks translations from `lang-region` or `lang`, so `zh-Hant` would fall back to
 * Simplified Chinese strings. Script subtags are mapped to the region Pagefind ships.
 */
function searchUiLanguage(language: string): string {
  const [base = '', script] = language.split('-');
  if (base.toLowerCase() !== 'zh') return language;
  if (script?.toLowerCase() === 'hant') return 'zh-TW';
  if (script?.toLowerCase() === 'hans') return 'zh-CN';
  return language;
}

const search: ComponentDefinition = {
  name: 'vibe-search',
  routes: ['search'],
  requiredOn: ['search'],
  render({ content, text }, className) {
    // base-url is a site path, so previews prefix it like any link and results stay in the preview.
    return `<div class="${classes('vibe-search', className)}" role="search"><pagefind-config lang="${escapeHtml(searchUiLanguage(content.site.language))}" base-url="/"></pagefind-config><pagefind-input placeholder="${escapeHtml(text.searchPlaceholder)}"></pagefind-input><pagefind-summary></pagefind-summary><pagefind-results></pagefind-results><noscript><p>${escapeHtml(text.searchNeedsJavaScript)} <a href="/blog/">${escapeHtml(text.allPosts)}</a></p></noscript></div>`;
  },
  assets: ['search'],
};

const rssLink: ComponentDefinition = {
  name: 'vibe-rss-link',
  routes: null,
  render: ({ text }, className) =>
    `<a class="${classes('vibe-rss-link', className)}" href="/rss.xml" type="application/rss+xml">${escapeHtml(text.rss)}</a>`,
};

/** Every component a design can place. Designs cannot register or load others. */
export const COMPONENTS: ReadonlyMap<string, ComponentDefinition> = new Map(
  [postContent, toc, pagination, postNavigation, tagList, search, rssLink].map((component) => [
    component.name,
    component,
  ]),
);

/** `vibe-outlet` belongs to layouts only; the renderer places the route there. */
export const OUTLET = 'vibe-outlet';

export function componentsFor(kind: RouteKind): Set<string> {
  return new Set(
    [...COMPONENTS.values()]
      .filter((component) => component.routes === null || component.routes.includes(kind))
      .map((component) => component.name),
  );
}

export function componentContext(content: ContentSnapshot, route: SiteRoute): ComponentContext {
  return {
    content,
    route,
    post:
      route.kind === 'post'
        ? (content.posts.find((item) => item.slug === route.postSlug) ?? null)
        : null,
    text: platformText(content.site.language),
  };
}

/** Component names and descriptions, for documentation and the design agent. */
export function componentCatalog(): {
  name: string;
  routes: readonly RouteKind[] | 'all';
  required: readonly RouteKind[];
}[] {
  return [
    { name: OUTLET, routes: [], required: [] },
    ...[...COMPONENTS.values()].map((component) => ({
      name: component.name,
      routes: component.routes ?? ('all' as const),
      required: component.requiredOn ?? [],
    })),
  ];
}

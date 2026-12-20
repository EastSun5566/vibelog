/**
 * The one script the platform adds to preview pages (and only to pages served by a preview
 * server, i.e. rendered with a `basePath`). It runs in the sandboxed preview frame and talks to
 * the Studio through a narrow message protocol:
 *
 * - to the Studio: `vibe:page` (the route shown, after every load) and `vibe:scroll`;
 * - from the Studio: `vibe:scroll-to`, to keep the reading position across updates, and
 *   `vibe:style-draft`, CSS the design agent is still writing (ADR-034). The Studio sends only CSS
 *   the server checked with the design CSS policy; the frame adopts it as a constructed stylesheet
 *   after the page's own, and drops it with `css: ''` or the next page load.
 *
 * Links that leave the preview are not followed, so the frame cannot be navigated to other
 * sites. The page's own CSP (`script-src 'self'`) still applies; designs cannot add scripts.
 */
export const PREVIEW_RUNTIME_PATH = '/__vibe/preview.js';

/** Messages the preview frame sends. The Studio must validate them; this is their shape. */
export type PreviewFrameMessage =
  | { type: 'vibe:page'; path: string; title: string; sequence: number }
  | { type: 'vibe:scroll'; y: number };

/**
 * Longest draft stylesheet, in UTF-16 code units: the frame adopts no longer one, and the
 * Studio's server checks none (ADR-034). One limit for both, so they cannot drift apart.
 */
export const MAX_STYLE_DRAFT_LENGTH = 512 * 1024;

/** The messages the preview frame accepts. */
export type PreviewParentMessage =
  | { type: 'vibe:scroll-to'; y: number }
  | { type: 'vibe:style-draft'; css: string };

/**
 * The runtime's source for one Studio origin. The origin comes from server configuration, never
 * from a request, and is embedded as a JSON string.
 */
export function previewRuntimeScript(studioOrigin: string): string {
  const origin = new URL(studioOrigin).origin;
  return `// VibeLog preview runtime (platform code)
const studio = ${JSON.stringify(origin)};
const base = new URL('../', import.meta.url);
const match = /\\/(\\d+)\\/$/u.exec(base.pathname);
const sequence = match ? Number(match[1]) : -1;
const prefix = base.pathname.slice(0, -1);
const routeOf = (url) =>
  url.origin === base.origin && url.pathname.startsWith(base.pathname)
    ? url.pathname.slice(prefix.length) + url.search + url.hash
    : null;
const send = (message) => window.parent.postMessage(message, studio);
send({ type: 'vibe:page', path: routeOf(new URL(location.href)) ?? '/', title: document.title, sequence });
let pending = false;
addEventListener('scroll', () => {
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    send({ type: 'vibe:scroll', y: Math.round(scrollY) });
  }, 100);
}, { passive: true });
let draft = null;
const showDraft = (css) => {
  if (!draft && css === '') return;
  draft ??= new CSSStyleSheet();
  const others = document.adoptedStyleSheets.filter((sheet) => sheet !== draft);
  if (css === '') {
    document.adoptedStyleSheets = others;
    return;
  }
  try {
    draft.replaceSync(css);
    document.adoptedStyleSheets = [...others, draft];
  } catch {
    document.adoptedStyleSheets = others;
  }
};
addEventListener('message', (event) => {
  if (event.source !== window.parent || event.origin !== studio) return;
  const data = event.data;
  if (data && data.type === 'vibe:style-draft') {
    if (typeof data.css === 'string' && data.css.length <= ${String(MAX_STYLE_DRAFT_LENGTH)}) showDraft(data.css);
    return;
  }
  if (!data || data.type !== 'vibe:scroll-to' || !Number.isFinite(data.y)) return;
  scrollTo(0, data.y);
  // Images still loading can make the page too short for now: try again once it has loaded,
  // unless the reader has scrolled since.
  if (document.readyState === 'complete') return;
  const reached = scrollY;
  addEventListener('load', () => {
    if (Math.abs(scrollY - reached) < 2) scrollTo(0, data.y);
  }, { once: true });
});
document.addEventListener('click', (event) => {
  const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!link) return;
  const url = new URL(link.getAttribute('href'), location.href);
  if (routeOf(url) === null) event.preventDefault();
}, true);
`;
}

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
 * - pick mode (ADR-039): `vibe:pick` turns it on or off; while on, the element under the pointer
 *   is outlined and a click selects it instead of following links, answered with `vibe:picked`
 *   (a selector path, what the element is and a short excerpt) or, on Escape, `vibe:pick-ended`.
 *   `vibe:match` finds an element by such a path, outlines it, and answers `vibe:matched` with
 *   the selectors it matches and those only an ancestor matches. The frame cannot read the
 *   stylesheets (its origin is opaque), so the Studio parses them and sends the selectors.
 * - `vibe:highlight` (ADR-041) outlines the elements some selectors match, for a line of a change
 *   summary, and answers `vibe:highlighted` with how many; `reveal` scrolls to the first one, and
 *   an empty list clears it. With `tokens`, only elements whose look follows one of them count: a
 *   link whose color another rule sets does not follow the link color. It is separate from the
 *   picked element's outline.
 * - `vibe:measure` (ADR-042) waits for the frame to have a width, then answers `vibe:measured`
 *   with how the page fits it: whether it is wider than the screen, the height of the contents
 *   list, the worst table and the code lines cut off; or `vibe:unmeasured` when it never gets
 *   that width. The Studio asks this of a hidden frame.
 *
 * Links that leave the preview are not followed, so the frame cannot be navigated to other
 * sites. The page's own CSP (`script-src 'self'`) still applies; designs cannot add scripts.
 */
export const PREVIEW_RUNTIME_PATH = '/__vibe/preview.js';

/** Messages the preview frame sends. The Studio must validate them; this is their shape. */
export type PreviewFrameMessage =
  | { type: 'vibe:page'; path: string; title: string; sequence: number }
  | { type: 'vibe:scroll'; y: number }
  | {
      type: 'vibe:picked';
      /** A selector path to the element, e.g. `body > main > article > h1`. */
      target: string;
      kind: PickedKind;
      /** What the element is, for the writer, e.g. "Page title". */
      label: string;
      tag: string;
      /** The start of the element's text. */
      text: string;
    }
  | { type: 'vibe:pick-ended' }
  | {
      type: 'vibe:matched';
      id: number;
      found: boolean;
      /** Indexes of the selectors the element matches. */
      direct: number[];
      /** Indexes of the selectors that only one of its ancestors matches. */
      inherited: number[];
    }
  /** How many elements of the page the selectors match, those past the limit included. */
  | { type: 'vibe:highlighted'; id: number; count: number }
  | ({ type: 'vibe:measured'; id: number } & FitMeasurement)
  /** The frame did not get the width it was to be measured at. */
  | { type: 'vibe:unmeasured'; id: number };

/** How a page fits the frame it is in, in CSS pixels (ADR-042). */
export interface FitMeasurement {
  width: number;
  height: number;
  /** How much wider than the frame the page is, when it scrolls sideways; else 0. */
  over: number;
  /** The element that reaches furthest out: its tag and classes. */
  widest: string | null;
  /** The contents list as it shows, before the post's text or following the reader (sticky). */
  contents: { height: number; before: boolean; sticky: boolean } | null;
  /** The table that scrolls sideways the most: the width it needs and the width it has. */
  table: { need: number; room: number } | null;
  /** Lines of the post's code blocks, and how many are cut off at the side. */
  code: { lines: number; cut: number };
}

/** What a picked element is, read from the platform's markup (ADR-039). */
export const PICKED_KINDS = [
  'code',
  'image',
  'title',
  'post-heading',
  'heading',
  'link',
  'post-text',
  'header',
  'footer',
  'nav',
  'other',
] as const;
export type PickedKind = (typeof PICKED_KINDS)[number];

/** Bounds of the pick messages, for the frame and for the Studio that checks them. */
export const PICK_LIMITS = {
  target: 512,
  text: 80,
  selectors: 2000,
  selector: 1024,
  /** Elements outlined at once for a change summary (ADR-041). */
  highlights: 100,
} as const;

/**
 * Longest draft stylesheet, in UTF-16 code units: the frame adopts no longer one, and the
 * Studio's server checks none (ADR-034). One limit for both, so they cannot drift apart.
 */
export const MAX_STYLE_DRAFT_LENGTH = 512 * 1024;

/** The messages the preview frame accepts. */
export type PreviewParentMessage =
  | { type: 'vibe:scroll-to'; y: number }
  | { type: 'vibe:style-draft'; css: string }
  | { type: 'vibe:pick'; on: boolean }
  | { type: 'vibe:match'; id: number; target: string; selectors: string[] }
  | {
      type: 'vibe:highlight';
      id: number;
      selectors: string[];
      /** Root custom properties the elements must follow; empty for any match. */
      tokens: string[];
      reveal: boolean;
    }
  /** Measures the page once the frame is `width` pixels wide. */
  | { type: 'vibe:measure'; id: number; width: number };

/**
 * Pick mode (ADR-039), appended to the runtime. Plain JavaScript in a raw string: no template
 * substitutions, so its regular expressions keep their backslashes.
 */
const PICK_RUNTIME = String.raw`
let picking = false;
let picked = null;
let shown = null;
const outline = document.createElement('div');
outline.setAttribute('data-vibe-pick', '');
const pickSheet = new CSSStyleSheet();
pickSheet.replaceSync('[data-vibe-pick]{position:fixed;z-index:2147483647;display:none;box-sizing:border-box;pointer-events:none;border:2px solid #2f5bea;border-radius:2px;background:rgba(47,91,234,.08)}[data-vibe-pick][data-on]{display:block}html[data-vibe-picking],html[data-vibe-picking] *{cursor:crosshair!important}');
const place = () => {
  if (!shown || !shown.isConnected) {
    outline.removeAttribute('data-on');
    return;
  }
  const box = shown.getBoundingClientRect();
  outline.style.top = box.top + 'px';
  outline.style.left = box.left + 'px';
  outline.style.width = box.width + 'px';
  outline.style.height = box.height + 'px';
  outline.setAttribute('data-on', '');
};
const show = (element) => {
  if (!document.adoptedStyleSheets.includes(pickSheet))
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, pickSheet];
  if (!outline.isConnected) document.documentElement.append(outline);
  shown = element;
  place();
};
addEventListener('scroll', place, { passive: true });
addEventListener('resize', place);
const setPicking = (on) => {
  picking = on;
  document.documentElement.toggleAttribute('data-vibe-picking', on);
  if (!on) show(picked);
};
const MEANINGFUL = 'pre, .vibe-code, figure, img, h1, h2, h3, h4, h5, h6, a';
const elementAt = (event) => {
  const element = event.target instanceof Element ? event.target : null;
  if (!element || element === outline || element === document.documentElement || element === document.body)
    return null;
  return element.closest(MEANINGFUL) ?? element;
};
const kindOf = (element) => {
  if (element.closest('pre, .vibe-code')) return ['code', 'Code block'];
  if (element.closest('figure, img, picture')) return ['image', 'Image'];
  const inPost = element.closest('.vibe-post-content') !== null;
  const heading = element.closest('h1, h2, h3, h4, h5, h6');
  if (heading && heading.localName === 'h1') return ['title', 'Page title'];
  if (heading) return inPost ? ['post-heading', 'Heading in a post'] : ['heading', 'Heading'];
  if (element.closest('a')) return ['link', 'Link'];
  if (inPost) return ['post-text', 'Post text'];
  if (element.closest('header, [role=banner]')) return ['header', 'Site header'];
  if (element.closest('footer, [role=contentinfo]')) return ['footer', 'Site footer'];
  if (element.closest('nav')) return ['nav', 'Navigation'];
  return ['other', element.localName + ' element'];
};
const stepOf = (element, classes) => {
  let step = element.localName;
  if (classes) for (const name of [...element.classList].slice(0, 3)) step += '.' + CSS.escape(name);
  const parent = element.parentElement;
  if (parent) {
    const same = [...parent.children].filter((child) => child.localName === element.localName);
    if (same.length > 1) step += ':nth-of-type(' + (same.indexOf(element) + 1) + ')';
  }
  return step;
};
// Always anchored at <body> or an id, so it names one element; without classes when too long.
const pathOf = (element, classes) => {
  const steps = [];
  for (let node = element; node; node = node.parentElement) {
    if (node === document.body || node === document.documentElement) {
      steps.unshift('body');
      break;
    }
    if (node.id && node.id.length <= 64) {
      steps.unshift('#' + CSS.escape(node.id));
      break;
    }
    steps.unshift(stepOf(node, classes));
  }
  return steps.join(' > ');
};
const targetOf = (element) => {
  for (const classes of [true, false]) {
    const path = pathOf(element, classes);
    if (path.length <= 512) return path;
  }
  return null;
};
addEventListener('mousemove', (event) => {
  if (!picking) return;
  const element = elementAt(event);
  if (element) show(element);
}, { capture: true, passive: true });
addEventListener('click', (event) => {
  if (!picking) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const element = elementAt(event);
  if (!element) return;
  const target = targetOf(element);
  if (target === null) {
    // Nested too deep to name in 512 characters: pick mode ends without a pick.
    setPicking(false);
    send({ type: 'vibe:pick-ended' });
    return;
  }
  picked = element;
  setPicking(false);
  const [kind, label] = kindOf(element);
  send({
    type: 'vibe:picked',
    target,
    kind,
    label,
    tag: element.localName,
    text: (element.textContent || element.getAttribute('alt') || '').replace(/\s+/gu, ' ').trim().slice(0, 80),
  });
}, true);
addEventListener('keydown', (event) => {
  if (!picking || event.key !== 'Escape') return;
  setPicking(false);
  send({ type: 'vibe:pick-ended' });
}, true);
// States a static page is not in, and parts that are not elements. Outside parentheses a state is
// dropped ('a:hover' styles the link when hovered); inside them it is a state the page is not in
// at rest, whatever the pointer does ('a:not(:hover)' styles the link at rest). Parts that are
// not elements are dropped; a selector that leaves invalid is matched as written.
const STATE = /:(?:hover|focus-visible|focus-within|focus|active|visited|target)\b/uy;
const PART = /::?(?:before|after|first-line|first-letter|marker|placeholder|selection|backdrop|file-selector-button)\b/uy;
const plainOf = (selector) => {
  let out = '';
  let depth = 0;
  for (let index = 0; index < selector.length; ) {
    const char = selector[index];
    if (char === ':') {
      PART.lastIndex = index;
      const part = PART.exec(selector);
      if (part) {
        index += part[0].length;
        continue;
      }
      STATE.lastIndex = index;
      const state = STATE.exec(selector);
      if (state) {
        if (depth > 0) out += ':not(*)';
        index += state[0].length;
        continue;
      }
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    out += char;
    index += 1;
  }
  return out.trim();
};
const matches = (element, selector) => {
  try {
    return element.matches(selector);
  } catch {
    return false;
  }
};
const matchAll = (data) => {
  let element = null;
  try {
    element = typeof data.target === 'string' && data.target.length <= 512 ? document.querySelector(data.target) : null;
  } catch {
    element = null;
  }
  picked = element;
  show(element);
  const direct = [];
  const inherited = [];
  if (element && Array.isArray(data.selectors) && data.selectors.length <= 2000)
    data.selectors.forEach((selector, index) => {
      if (typeof selector !== 'string' || selector.length > 1024) return;
      const stripped = plainOf(selector);
      let plain = selector;
      try {
        if (stripped) {
          document.documentElement.matches(stripped);
          plain = stripped;
        }
      } catch {
        plain = selector;
      }
      if (matches(element, plain)) direct.push(index);
      else {
        for (let node = element.parentElement; node; node = node.parentElement)
          if (matches(node, plain)) {
            inherited.push(index);
            break;
          }
      }
    });
  send({ type: 'vibe:matched', id: data.id, found: element !== null, direct, inherited });
};
const markSheet = new CSSStyleSheet();
markSheet.replaceSync('[data-vibe-changed]{outline:2px dashed #2f5bea!important;outline-offset:2px!important}');
const SIDES = ['Top', 'Right', 'Bottom', 'Left'];
// Every side, corner and size: a token may set only one of them.
const LOOK = ['color', 'backgroundColor', 'backgroundImage', 'boxShadow', 'textDecorationColor', 'fontFamily', 'fontSize', 'lineHeight', 'letterSpacing', 'gridTemplateColumns', 'rowGap', 'columnGap', 'width', 'minWidth', 'maxWidth', 'height', 'minHeight', 'maxHeight', 'outlineColor', 'outlineWidth', 'outlineOffset',
  ...SIDES.flatMap((side) => ['padding' + side, 'margin' + side, 'border' + side + 'Color', 'border' + side + 'Width']),
  ...['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map((corner) => 'border' + corner + 'Radius')];
const lookOf = (element) =>
  [null, '::before', '::after'].map((part) => {
    const style = getComputedStyle(element, part);
    return part && style.content === 'none' ? '' : LOOK.map((name) => style[name]).join('|');
  }).join('||');
const stillSheet = new CSSStyleSheet();
stillSheet.replaceSync('*,*::before,*::after{transition:none!important}');
// Swaps the tokens for a value no design uses, for the length of this call (nothing is painted),
// and keeps the elements whose computed look changes with it.
const following = (elements, tokens) => {
  const root = document.documentElement;
  const names = tokens.filter((name) => typeof name === 'string' && /^--[\w-]{1,64}$/u.test(name)).slice(0, 20);
  const sheets = document.adoptedStyleSheets;
  document.adoptedStyleSheets = [...sheets, stillSheet];
  const before = elements.map(lookOf);
  const kept = names.map((name) => [name, root.style.getPropertyValue(name), root.style.getPropertyPriority(name)]);
  for (const name of names) root.style.setProperty(name, 'rgb(1, 2, 3)', 'important');
  const after = elements.map(lookOf);
  for (const [name, value, priority] of kept)
    if (value) root.style.setProperty(name, value, priority);
    else root.style.removeProperty(name);
  if (!root.getAttribute('style')) root.removeAttribute('style');
  // The old values are computed again while transitions are off, so none of them runs.
  elements.forEach(lookOf);
  document.adoptedStyleSheets = sheets;
  return elements.filter((_, index) => before[index] !== after[index]);
};
const highlight = (data) => {
  for (const element of document.querySelectorAll('[data-vibe-changed]')) element.removeAttribute('data-vibe-changed');
  const found = new Set();
  if (Array.isArray(data.selectors) && data.selectors.length <= 2000)
    for (const selector of data.selectors) {
      if (typeof selector !== 'string' || selector.length > 1024) continue;
      for (const plain of [plainOf(selector), selector]) {
        if (!plain) continue;
        try {
          for (const element of document.querySelectorAll(plain)) found.add(element);
          break;
        } catch {
          // Not a selector once its states are out: try it as written.
        }
      }
    }
  found.delete(outline);
  // An element that takes no room (display: none, an empty wrapper) shows nothing to point at.
  let seen = [...found].filter((element) => element.getClientRects().length > 0);
  if (Array.isArray(data.tokens) && data.tokens.length) seen = following(seen.slice(0, 1000), data.tokens);
  if (seen.length && !document.adoptedStyleSheets.includes(markSheet))
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, markSheet];
  for (const element of seen.slice(0, 100)) element.setAttribute('data-vibe-changed', '');
  if (data.reveal === true && seen.length) {
    // In page order: selectors come in the order of the stylesheet.
    const first = seen.reduce((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING ? b : a));
    first.scrollIntoView({ block: first.getBoundingClientRect().height > innerHeight ? 'start' : 'center' });
  }
  send({ type: 'vibe:highlighted', id: data.id, count: seen.length });
};
`;

/**
 * Measuring how a page fits (ADR-042), appended to the runtime: plain JavaScript like the above.
 */
const FIT_RUNTIME = String.raw`
// A phone's scrollbar takes no room: without this, the writer's own would look like a wide page.
const barSheet = new CSSStyleSheet();
barSheet.replaceSync('html{scrollbar-width:none!important}');
const scrolls = (element) => ['auto', 'scroll'].includes(getComputedStyle(element).overflowX);
const clips = (element) => getComputedStyle(element).overflowX !== 'visible';
const widestOf = (width) => {
  let widest = null;
  let edge = width + 1;
  const visit = (element) => {
    const { right, width: own } = element.getBoundingClientRect();
    if (own > 0 && right >= edge) {
      edge = right;
      widest = element;
    }
    if (element !== document.body && clips(element)) return;
    for (const child of element.children) visit(child);
  };
  visit(document.body);
  if (!widest) return null;
  return [widest.localName, ...[...widest.classList].slice(0, 3)].join('.').slice(0, 100);
};
const fitOf = () => {
  const root = document.documentElement;
  const width = root.clientWidth;
  // A design that hides what sticks out (a full-width band) does not scroll sideways.
  const hidden = [root, document.body].some((element) => ['hidden', 'clip'].includes(getComputedStyle(element).overflowX));
  const over = hidden ? 0 : Math.max(0, root.scrollWidth - width);
  const post = document.querySelector('.vibe-post-content');
  const list = document.querySelector('.vibe-toc');
  let contents = null;
  if (list && list.getClientRects().length) {
    let height = list.getBoundingClientRect().height;
    let sticky = false;
    for (let node = list; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      // A list that scrolls inside a box is as tall as the box.
      if (style.overflowY !== 'visible') height = Math.min(height, node.getBoundingClientRect().height);
      if (style.position === 'sticky' || style.position === 'fixed') {
        sticky = true;
        break;
      }
    }
    const before = post !== null && list.getBoundingClientRect().top + height <= post.getBoundingClientRect().top + 1;
    contents = { height: Math.round(height), before, sticky };
  }
  let table = null;
  for (const element of [...document.querySelectorAll('.vibe-post-content table')].slice(0, 200)) {
    let box = element;
    while (box && !scrolls(box)) box = box.closest('.vibe-post-content') === box ? null : box.parentElement;
    if (!box || box.scrollWidth <= box.clientWidth + 1) continue;
    if (!table || box.scrollWidth - box.clientWidth > table.need - table.room)
      table = { need: box.scrollWidth, room: box.clientWidth };
  }
  const code = { lines: 0, cut: 0 };
  for (const block of [...document.querySelectorAll('.vibe-post-content .vibe-code')].slice(0, 200)) {
    const box = block.getBoundingClientRect();
    const end = box.right - parseFloat(getComputedStyle(block).borderRightWidth);
    const wide = block.scrollWidth > block.clientWidth + 1;
    for (const line of [...block.querySelectorAll('.line')].slice(0, 2000)) {
      if (!line.textContent.trim()) continue;
      code.lines += 1;
      if (wide && line.getBoundingClientRect().right > end + 1) code.cut += 1;
    }
  }
  return { width, height: innerHeight, over, widest: over > 0 ? widestOf(width) : null, contents, table, code };
};
const measureFit = (id, width, left = 60) => {
  if (!document.adoptedStyleSheets.includes(barSheet))
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, barSheet];
  if (innerWidth !== width) {
    // The frame's new size arrives after the message; give up after three seconds.
    if (left > 0) setTimeout(() => measureFit(id, width, left - 1), 50);
    else send({ type: 'vibe:unmeasured', id });
    return;
  }
  send({ type: 'vibe:measured', id, ...fitOf() });
};
`;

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
${PICK_RUNTIME}${FIT_RUNTIME}send({ type: 'vibe:page', path: routeOf(new URL(location.href)) ?? '/', title: document.title, sequence });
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
  if (data && data.type === 'vibe:pick') {
    setPicking(data.on === true);
    return;
  }
  if (data && data.type === 'vibe:match') {
    if (Number.isSafeInteger(data.id)) matchAll(data);
    return;
  }
  if (data && data.type === 'vibe:highlight') {
    if (Number.isSafeInteger(data.id)) highlight(data);
    return;
  }
  if (data && data.type === 'vibe:measure') {
    if (Number.isSafeInteger(data.id) && Number.isFinite(data.width)) measureFit(data.id, data.width);
    return;
  }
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

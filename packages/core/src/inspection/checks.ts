// Browser-side checks, run in the inspected page. They are kept as source text: test runners and
// bundlers may wrap functions in helpers (such as `__name`) the page does not have.

export interface PageFinding {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  excerpt?: string;
}

export interface PageCheck {
  metrics: {
    documentWidth: number;
    viewportWidth: number;
    nodeCount: number;
    brokenImageCount: number;
  };
  findings: PageFinding[];
}

/** An expression that evaluates to a `PageCheck` for the current page. */
export const PAGE_CHECKS = String.raw`(() => {
  const root = document.documentElement;
  const body = document.body;
  const vw = root.clientWidth;
  const documentWidth = Math.max(root.scrollWidth, body ? body.scrollWidth : 0);
  const findings = [];
  const describe = (element) => {
    const parts = [];
    for (let node = element, depth = 0; node && node.nodeType === 1 && depth < 3; node = node.parentElement, depth += 1) {
      let part = node.localName;
      if (node.id) part += '#' + node.id;
      const classes = Array.from(node.classList).slice(0, 2);
      if (classes.length) part += '.' + classes.join('.');
      parts.unshift(part);
      if (node.id || node === body) break;
    }
    return parts.join(' > ');
  };
  const scrollsOrClips = (element) => {
    for (let node = element.parentElement; node && node !== body; node = node.parentElement) {
      if (getComputedStyle(node).overflowX !== 'visible') return true;
    }
    return false;
  };
  const hiddenBy = (element) => {
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none') return 'display: none on ' + describe(node);
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return 'visibility: ' + style.visibility + ' on ' + describe(node);
      if (Number(style.opacity) < 0.1) return 'opacity: ' + style.opacity + ' on ' + describe(node);
    }
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return 'it has no size (' + Math.round(rect.width) + '×' + Math.round(rect.height) + ')';
    if (rect.right <= 0 || rect.left >= documentWidth) return 'it is outside the page (left ' + Math.round(rect.left) + 'px)';
    if (parseFloat(getComputedStyle(element).fontSize) < 4) return 'its font size is ' + getComputedStyle(element).fontSize;
    return null;
  };
  const all = body ? Array.from(body.querySelectorAll('*')) : [];

  // Horizontal overflow: the page scrolls sideways. Name the outermost elements that stick out.
  if (documentWidth > vw + 1) {
    const offenders = [];
    for (const element of all) {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.right <= vw + 1) continue;
      const parent = element.parentElement;
      if (parent && parent !== body && parent.getBoundingClientRect().right > vw + 1) continue;
      if (scrollsOrClips(element)) continue;
      offenders.push(describe(element) + ' (width ' + Math.round(rect.width) + 'px, right edge at ' + Math.round(rect.right) + 'px)');
      if (offenders.length === 5) break;
    }
    findings.push({
      code: 'inspect.horizontal-overflow',
      severity: 'error',
      message: 'The page is ' + documentWidth + 'px wide in a ' + vw + 'px viewport, so it scrolls sideways' + (offenders.length ? '. Widest: ' + offenders[0] : ''),
      excerpt: offenders.join('\n') || undefined,
    });
  }

  // Text cut off by overflow: hidden or clip (an ellipsis is a choice, not a problem).
  let clipped = 0;
  for (const element of all) {
    if (clipped === 3) break;
    const style = getComputedStyle(element);
    if (style.overflowX !== 'hidden' && style.overflowX !== 'clip') continue;
    if (style.textOverflow === 'ellipsis' || element.closest('pre, .vibe-code, .visually-hidden')) continue;
    if (element.scrollWidth <= element.clientWidth + 2 || !element.textContent.trim()) continue;
    if (element.clientWidth <= 1) continue;
    clipped += 1;
    findings.push({
      code: 'inspect.clipped-content',
      severity: 'warning',
      message: describe(element) + ' cuts off its content: ' + element.scrollWidth + 'px of content in ' + element.clientWidth + 'px',
      excerpt: element.textContent.trim().replace(/\s+/g, ' ').slice(0, 80),
    });
  }

  // The article and the search UI must be visible.
  for (const [selector, code, what] of [
    ['.vibe-post-content', 'inspect.article-hidden', 'The article'],
    ['.vibe-search', 'inspect.search-hidden', 'The search box'],
  ]) {
    const element = document.querySelector(selector);
    if (!element) continue;
    const reason = hiddenBy(element);
    if (reason) findings.push({ code, severity: 'error', message: what + ' (' + selector + ') is not visible: ' + reason });
  }
  const paragraph = document.querySelector('.vibe-post-content p');
  if (paragraph && parseFloat(getComputedStyle(paragraph).fontSize) < 14)
    findings.push({
      code: 'inspect.small-text',
      severity: 'warning',
      message: 'Article text is ' + getComputedStyle(paragraph).fontSize + '; use at least 16px for body text',
    });

  // Navigation links that cannot be seen or reached (links in a closed <details> menu are fine).
  const hiddenLinks = [];
  for (const link of document.querySelectorAll('header a[href], nav a[href]')) {
    if (link.closest('details:not([open])') || link.closest('.visually-hidden, .vibe-skip-link')) continue;
    const rect = link.getBoundingClientRect();
    if (rect.width <= 1 && rect.height <= 1 && getComputedStyle(link).position === 'absolute') continue;
    const reason = hiddenBy(link) || (rect.left >= vw || rect.right <= 0 ? 'it is outside the viewport' : null);
    if (reason) hiddenLinks.push((link.textContent.trim() || link.getAttribute('href')) + ': ' + reason);
  }
  if (hiddenLinks.length)
    findings.push({
      code: 'inspect.navigation-hidden',
      severity: 'error',
      message: hiddenLinks.length + ' navigation link' + (hiddenLinks.length === 1 ? ' is' : 's are') + ' not visible at ' + vw + 'px: ' + hiddenLinks[0],
      excerpt: hiddenLinks.slice(0, 5).join('\n'),
    });

  // Broken images.
  const broken = Array.from(document.images).filter((image) => !image.complete || image.naturalWidth === 0);
  for (const image of broken.slice(0, 5))
    findings.push({
      code: 'inspect.broken-image',
      severity: 'error',
      message: 'An image did not load: ' + (image.getAttribute('src') || '(no src)'),
      excerpt: describe(image),
    });

  if (document.querySelectorAll('h1').length > 1)
    findings.push({
      code: 'inspect.multiple-h1',
      severity: 'warning',
      message: 'The page has ' + document.querySelectorAll('h1').length + ' <h1> elements; use one',
    });

  return {
    metrics: {
      documentWidth,
      viewportWidth: vw,
      nodeCount: document.getElementsByTagName('*').length,
      brokenImageCount: broken.length,
    },
    findings,
  };
})()`;

/** Accessibility rules run with axe-core: deterministic, and about the design rather than content. */
export const AXE_RULES = [
  'color-contrast',
  'link-name',
  'button-name',
  'image-alt',
  'empty-heading',
  'heading-order',
  'page-has-heading-one',
  'document-title',
  'html-has-lang',
  'list',
  'listitem',
  'landmark-unique',
  'label',
  'nested-interactive',
  'aria-allowed-attr',
  'aria-hidden-focus',
] as const;

export interface AxeViolation {
  id: string;
  impact: 'minor' | 'moderate' | 'serious' | 'critical' | null;
  help: string;
  /** Elements that fail, of which `nodes` shows up to three. */
  count: number;
  nodes: { target: string; summary: string }[];
}

/**
 * An expression that runs axe-core (already loaded) and resolves to `AxeViolation[]`. Elements
 * inside the article and the search UI come from the writer's Markdown and the platform, not the
 * design: only their contrast (which the design's colors decide) is reported.
 */
export const RUN_AXE = `axe.run(document, {
  runOnly: { type: 'rule', values: ${JSON.stringify(AXE_RULES)} },
  resultTypes: ['violations'],
  elementRef: true,
}).then((result) => result.violations.map((violation) => {
  const nodes = violation.nodes.filter((node) =>
    violation.id === 'color-contrast' || !node.element || !node.element.closest('.vibe-post-content, .vibe-search'));
  return {
    id: violation.id,
    impact: violation.impact || null,
    help: violation.help,
    count: nodes.length,
    nodes: nodes.slice(0, 3).map((node) => ({
      target: node.target.join(' '),
      summary: (node.failureSummary || '').replace(/\\s+/g, ' ').slice(0, 240),
    })),
  };
}).filter((violation) => violation.count > 0))`;

import { html, parseFragment, serialize, type DefaultTreeAdapterMap } from 'parse5';
import { error, excerptOf, type Diagnostic } from '../shared/diagnostics.js';
import { checkInlineStyle } from './css.js';
import { isAllowedDesignHref, isSafeDocumentUrl, isSitePath } from './url.js';

export type Node = DefaultTreeAdapterMap['node'];
export type ParentNode = DefaultTreeAdapterMap['parentNode'];
export type ChildNode = DefaultTreeAdapterMap['childNode'];
export type Element = DefaultTreeAdapterMap['element'];
export type DocumentFragment = DefaultTreeAdapterMap['documentFragment'];

/** Elements a design may write. No scripts, styles, forms, embeds, frames, SVG or metadata. */
export const DESIGN_ELEMENTS: ReadonlySet<string> = new Set([
  'a',
  'abbr',
  'address',
  'article',
  'aside',
  'b',
  'bdi',
  'bdo',
  'blockquote',
  'br',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'data',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'main',
  'mark',
  'nav',
  'ol',
  'p',
  'pre',
  'q',
  's',
  'samp',
  'search',
  'section',
  'small',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'u',
  'ul',
  'var',
  'wbr',
]);

export const GLOBAL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'class',
  'id',
  'title',
  'lang',
  'dir',
  'role',
  'hidden',
  'tabindex',
  'style',
]);

export const ELEMENT_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  a: new Set(['href', 'rel', 'hreflang']),
  img: new Set(['src', 'alt', 'width', 'height', 'loading', 'decoding']),
  time: new Set(['datetime']),
  data: new Set(['value']),
  td: new Set(['colspan', 'rowspan', 'headers']),
  th: new Set(['colspan', 'rowspan', 'headers', 'scope', 'abbr']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  ol: new Set(['start', 'reversed', 'type']),
  li: new Set(['value']),
  details: new Set(['open', 'name']),
  blockquote: new Set(['cite']),
  q: new Set(['cite']),
  del: new Set(['cite', 'datetime']),
  ins: new Set(['cite', 'datetime']),
};

/** Attribute names only the platform writes; a design cannot forge them. */
function isReservedAttribute(name: string): boolean {
  return name.startsWith('data-pagefind') || name.startsWith('data-vibe');
}

function isDesignAttribute(element: string, name: string): boolean {
  if (isReservedAttribute(name)) return false;
  return (
    GLOBAL_ATTRIBUTES.has(name) ||
    ELEMENT_ATTRIBUTES[element]?.has(name) === true ||
    /^aria-[a-z]+$/u.test(name) ||
    /^data-[a-z0-9-]+$/u.test(name)
  );
}

export function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

export function attribute(element: Element, name: string): string | undefined {
  return element.attrs.find((item) => item.name === name)?.value;
}

export interface DesignMarkupPolicy {
  /** Platform components allowed in this markup, e.g. `vibe-toc`. */
  components: ReadonlySet<string>;
  /** Workspace file the markup came from, for diagnostics. */
  path?: string;
}

/** The element's start tag as written in HTML, shortened, e.g. `<img src="https://…">`. */
function openingTag(element: Element): string {
  const attributes = element.attrs
    .map(({ name, value }) =>
      value ? ` ${name}="${value.replaceAll('"', '&quot;')}"` : ` ${name}`,
    )
    .join('');
  return excerptOf(`<${element.tagName}${attributes}>`);
}

/**
 * Checks markup a design produced (template output) against the design allowlist.
 * The tree is checked as parsed, so what is checked is exactly what is later serialized.
 */
export function checkDesignMarkup(root: ParentNode, policy: DesignMarkupPolicy): Diagnostic[] {
  // Checked first and without recursion: the walks below and the serializer recurse.
  if (nestingDepth(root) > MAX_DESIGN_NESTING)
    return [
      error(
        'html.too-deep',
        `Elements nest more than ${String(MAX_DESIGN_NESTING)} levels deep`,
        policy.path,
      ),
    ];
  const diagnostics: Diagnostic[] = [];
  let current: Element | undefined;
  // Rendered output has no source positions; the offending tag shows what to look for.
  const report = (code: string, message: string) =>
    diagnostics.push(
      error(code, message, policy.path, { excerpt: current ? openingTag(current) : undefined }),
    );
  const visit = (node: ParentNode) => {
    for (const child of node.childNodes) {
      if (!isElement(child)) continue;
      current = child;
      const name = child.tagName;
      if (child.namespaceURI !== html.NS.HTML) {
        report('html.element-not-allowed', `<${name}> is not allowed`);
        continue;
      }
      if (name.startsWith('vibe-')) {
        if (!policy.components.has(name)) {
          report('html.component-not-allowed', `<${name}> is not available here`);
          continue;
        }
        for (const { name: attributeName } of child.attrs)
          if (attributeName !== 'class')
            report('html.attribute-not-allowed', `<${name}> only accepts class`);
        if (
          child.childNodes.some((item) => isElement(item) || ('value' in item && item.value.trim()))
        )
          report('html.component-children', `<${name}> must be empty: <${name}></${name}>`);
        continue;
      }
      if (!DESIGN_ELEMENTS.has(name)) {
        report('html.element-not-allowed', `<${name}> is not allowed`);
        continue;
      }
      for (const { name: attributeName, value } of child.attrs) {
        if (!isDesignAttribute(name, attributeName)) {
          report('html.attribute-not-allowed', `${attributeName} is not allowed on <${name}>`);
          continue;
        }
        if (attributeName === 'style') {
          const style = checkInlineStyle(value, policy.path);
          const excerpt = openingTag(child);
          diagnostics.push(...style.diagnostics.map((item) => ({ ...item, excerpt })));
        }
        if (attributeName === 'href' && !isAllowedDesignHref(value))
          report(
            'html.url-not-allowed',
            `href="${value.slice(0, 80)}" is not allowed; use site paths like /blog/`,
          );
        if (attributeName === 'src' && !isSitePath(value))
          report(
            'html.url-not-allowed',
            `Images must use site paths; ${value.slice(0, 80)} is not allowed`,
          );
        if (attributeName === 'cite' && !isSafeDocumentUrl(value))
          report('html.url-not-allowed', `cite="${value.slice(0, 80)}" is not allowed`);
      }
      visit(child);
    }
  };
  visit(root);
  return diagnostics;
}

/** Element nesting a design may produce; real layouts stay far below it. */
export const MAX_DESIGN_NESTING = 256;

/** The deepest element nesting under `root`, counted without recursion. */
export function nestingDepth(root: ParentNode): number {
  let deepest = 0;
  const stack: [ParentNode, number][] = [[root, 0]];
  for (let item = stack.pop(); item; item = stack.pop()) {
    const [node, depth] = item;
    if (depth > deepest) deepest = depth;
    for (const child of node.childNodes) if (isElement(child)) stack.push([child, depth + 1]);
  }
  return deepest;
}

/** Parses design output as an HTML fragment, dropping comments (without recursion). */
export function parseDesignFragment(html: string): DocumentFragment {
  const fragment = parseFragment(html);
  const stack: ParentNode[] = [fragment];
  for (let node = stack.pop(); node; node = stack.pop()) {
    node.childNodes = node.childNodes.filter((child) => child.nodeName !== '#comment');
    for (const child of node.childNodes) if (isElement(child)) stack.push(child);
  }
  return fragment;
}

export { serialize };

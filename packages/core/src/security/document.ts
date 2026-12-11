import { parse } from 'parse5';
import { error, type Diagnostic } from '../shared/diagnostics.js';
import { DIAGRAM_CLASS, isDiagramElement } from './diagram.js';
import { isElement, type ParentNode } from './html.js';
import { isSafeDocumentUrl } from './url.js';

const FORBIDDEN_ELEMENTS = new Set([
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'style',
  'template',
  'portal',
  'svg',
  'link',
  'meta',
  'title',
]);
/** Inputs the Markdown pipeline renders for task lists. */
function isTaskCheckbox(attrs: { name: string; value: string }[]): boolean {
  const names = new Set(attrs.map((item) => item.name));
  return (
    attrs.some((item) => item.name === 'type' && item.value === 'checkbox') && names.has('disabled')
  );
}
const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'xlink:href',
  'poster',
  'cite',
  'data',
  'srcset',
]);

export interface DocumentPolicy {
  /** Script sources the platform added. */
  scripts: ReadonlySet<string>;
  /** Stylesheets the platform added. */
  stylesheets: ReadonlySet<string>;
  /** The page's Content-Security-Policy: exactly one, in the head, with this value. */
  contentSecurityPolicy: string;
}

/**
 * Last check of a whole page as a browser will parse it: only platform scripts and styles,
 * no event handlers, no executable URLs, no frames or forms. The only SVG allowed is a diagram the
 * Markdown pipeline drew (`<svg class="pele">`), made of static SVG elements only. Runs on every
 * rendered page.
 */
export function checkDocument(html: string, policy: DocumentPolicy): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const report = (message: string) => diagnostics.push(error('document.unsafe', message));
  let policies = 0;
  const visit = (node: ParentNode, inHead: boolean, inDiagram: boolean) => {
    for (const child of node.childNodes) {
      if (!isElement(child)) continue;
      const name = child.tagName;
      const attrs = child.attrs;
      const value = (attribute: string) => attrs.find((item) => item.name === attribute)?.value;
      const diagram =
        inDiagram ||
        (name === 'svg' && (value('class') ?? '').split(/\s+/u).includes(DIAGRAM_CLASS));
      if (diagram) {
        if (!isDiagramElement(name)) report(`<${name}> is not allowed in a diagram`);
      } else if (name === 'script') {
        const type = value('type');
        const src = value('src');
        const trusted =
          (src !== undefined && type === 'module' && policy.scripts.has(src)) ||
          (src === undefined && type === 'application/ld+json' && inHead);
        if (!trusted) report('Script that the platform did not add');
      } else if (name === 'link') {
        if (!inHead) report('<link> outside the head');
        const rel = value('rel');
        if (rel === 'stylesheet' && !policy.stylesheets.has(value('href') ?? ''))
          report('Stylesheet that the platform did not add');
      } else if (name === 'meta') {
        const httpEquiv = value('http-equiv');
        if (!inHead) report('<meta> that the platform did not add');
        else if (httpEquiv?.toLowerCase() === 'content-security-policy') {
          policies += 1;
          if (value('content') !== policy.contentSecurityPolicy || policies > 1)
            report('Content-Security-Policy that the platform did not add');
        } else if (httpEquiv !== undefined) report('<meta> that the platform did not add');
      } else if (name === 'title') {
        if (!inHead) report('<title> outside the head');
      } else if (name === 'input') {
        if (!isTaskCheckbox(attrs)) report('<input> is not allowed');
      } else if (FORBIDDEN_ELEMENTS.has(name)) report(`<${name}> is not allowed`);
      for (const attribute of attrs) {
        if (attribute.name.startsWith('on')) report(`Event handler ${attribute.name}`);
        if (URL_ATTRIBUTES.has(attribute.name) && !isSafeDocumentUrl(attribute.value))
          report(`Unsafe URL in ${attribute.name}`);
      }
      visit(child, inHead || name === 'head', diagram);
    }
  };
  visit(parse(html), false, false);
  if (policies === 0) report('The page has no Content-Security-Policy');
  return diagnostics;
}

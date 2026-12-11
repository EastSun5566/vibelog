import type { Element, ElementContent, Root } from 'hast';
import { DIAGRAM_CLASS, isDiagramElement } from '../security/diagram.js';
import { isSafeDocumentUrl } from '../security/url.js';

/** hast property names that hold a URL in a diagram. */
const URL_PROPERTIES = new Set(['href', 'xLinkHref', 'src']);

function isDiagram(node: Element): boolean {
  const value = node.properties.className;
  return node.tagName === 'svg' && Array.isArray(value) && value.includes(DIAGRAM_CLASS);
}

/**
 * Keeps only static SVG in a diagram: elements outside the diagram allowlist are removed with
 * their content, and so are event handlers and URLs a document may not hold. Pele already escapes
 * text and filters links (`http`, `https`, `mailto`, `tel`) and images (`http`, `https`); this
 * holds the page check (`checkDocument`) even if a later pele draws something new.
 */
function cleanDiagram(node: Element): void {
  node.children = node.children.filter(
    (child): child is ElementContent => child.type !== 'element' || isDiagramElement(child.tagName),
  );
  node.properties = Object.fromEntries(
    Object.entries(node.properties).filter(
      ([name, value]) =>
        !/^on/iu.test(name) && (!URL_PROPERTIES.has(name) || isSafeDocumentUrl(String(value))),
    ),
  );
  for (const child of node.children) if (child.type === 'element') cleanDiagram(child);
}

/**
 * Runs right after rehype-pele, which draws Mermaid code blocks (```` ```mermaid ````) as inline
 * SVG: no browser, no client script. A block pele cannot draw stays a code block.
 */
export function rehypeCleanDiagrams() {
  return (tree: Root) => {
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== 'element') continue;
        if (isDiagram(child)) cleanDiagram(child);
        else visit(child);
      }
    };
    visit(tree);
  };
}

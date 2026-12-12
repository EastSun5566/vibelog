/**
 * Diagrams that the Markdown pipeline draws from Mermaid code blocks (pele, through rehype-pele)
 * are the only SVG a page may hold. Designs cannot write SVG, and raw HTML in posts is escaped
 * when it is imported, so an `<svg>` can only come from the pipeline.
 */

/** Class pele puts on the root `<svg>` of every diagram. */
export const DIAGRAM_CLASS = 'pele';

/**
 * Static SVG elements a diagram may contain, lowercased. No scripts, styles, `foreignObject`
 * (HTML inside SVG), `use` (references to other documents) or animation, which can set URLs.
 */
export const DIAGRAM_ELEMENTS: ReadonlySet<string> = new Set([
  'a',
  'circle',
  'clippath',
  'defs',
  'desc',
  'ellipse',
  'g',
  'image',
  'line',
  'lineargradient',
  'marker',
  'path',
  'polygon',
  'polyline',
  'radialgradient',
  'rect',
  'stop',
  'svg',
  'text',
  'title',
  'tspan',
]);

export function isDiagramElement(tagName: string): boolean {
  return DIAGRAM_ELEMENTS.has(tagName.toLowerCase());
}

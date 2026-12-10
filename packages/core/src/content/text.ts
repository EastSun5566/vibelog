import { parseFragment } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

type Node = DefaultTreeAdapterMap['node'];

const SKIPPED = new Set(['annotation', 'script', 'style', 'template']);
const BLOCK = new Set([
  'p',
  'li',
  'pre',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'dt',
  'dd',
  'div',
  'table',
  'section',
  'figure',
  'figcaption',
  'br',
  'hr',
]);

/** Plain text of trusted article HTML: block boundaries become spaces, math source is skipped. */
export function htmlToText(html: string): string {
  const parts: string[] = [];
  const visit = (node: Node) => {
    if (node.nodeName === '#text' && 'value' in node) {
      parts.push(node.value);
      return;
    }
    if ('tagName' in node && SKIPPED.has(node.tagName)) return;
    const block = 'tagName' in node && BLOCK.has(node.tagName);
    if (block) parts.push(' ');
    if ('childNodes' in node) for (const child of node.childNodes) visit(child);
    if (block) parts.push(' ');
  };
  visit(parseFragment(html));
  return parts.join('').replace(/\s+/gu, ' ').trim();
}

const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/gu;

/** About 200 words or 400 CJK characters a minute; at least one minute. */
export function readingTimeMinutes(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  const words = text.replace(CJK, ' ').split(/\s+/u).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200 + cjk / 400));
}

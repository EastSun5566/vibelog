import type { ShikiConfig, UnifiedProcessorOptions } from '@astrojs/markdown-remark';
import { defListHastHandlers, remarkDefinitionList } from 'remark-definition-list';
import remarkDirective from 'remark-directive';
import remarkGfm from 'remark-gfm';
import remarkGemoji from 'remark-gemoji';
import { rehypeKatex, remarkMath } from '../core/math-plugins.js';
import { remarkHackmdCompatibility } from './hackmd.js';

interface ShikiElement {
  properties: Record<string, unknown>;
}

interface ShikiTransformerContext {
  options: { meta?: { __raw?: string } };
  addClassToHast(element: ShikiElement, className: string): ShikiElement;
}

function codeMetadata(raw = ''): {
  highlights: Set<number>;
  start: number | undefined;
  wrap: boolean;
} {
  const startMatch = /(?:^|\s)line-start=(\d+)(?:\s|$)/u.exec(raw);
  const start = startMatch?.[1] ? Number.parseInt(startMatch[1], 10) : undefined;
  const highlights = new Set<number>();
  const highlightMatch = /\[([\d,\s-]+)\]/u.exec(raw);
  if (highlightMatch?.[1]) {
    for (const range of highlightMatch[1].split(',')) {
      const [firstRaw, lastRaw] = range.trim().split('-');
      const first = Number.parseInt(firstRaw ?? '', 10);
      const last = Number.parseInt(lastRaw ?? firstRaw ?? '', 10);
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < 1 ||
        last < first ||
        last - first > 1_000
      )
        continue;
      for (let line = first; line <= last; line += 1) highlights.add(line);
    }
  }
  return {
    highlights,
    start: Number.isSafeInteger(start) && (start ?? 0) > 0 ? start : undefined,
    wrap: /(?:^|\s)wrap-code(?:\s|$)/u.test(raw),
  };
}

const codeMetadataTransformer = {
  name: 'vibelog-code-metadata',
  pre(this: ShikiTransformerContext, element: ShikiElement) {
    const metadata = codeMetadata(this.options.meta?.__raw);
    if (metadata.start !== undefined) {
      this.addClassToHast(element, 'has-line-numbers');
      element.properties.dataLineStart = String(metadata.start);
    }
    if (metadata.wrap) this.addClassToHast(element, 'wrap-code');
  },
  line(this: ShikiTransformerContext, element: ShikiElement, line: number) {
    const metadata = codeMetadata(this.options.meta?.__raw);
    const displayLine = (metadata.start ?? 1) + line - 1;
    if (metadata.start !== undefined) element.properties.dataLineNumber = String(displayLine);
    if (metadata.highlights.has(displayLine)) this.addClassToHast(element, 'highlighted');
  },
};

/** Shiki settings shared by the Astro build and the V3 content pipeline. */
export const markdownShikiConfig: Partial<ShikiConfig> = {
  themes: {
    light: 'github-light-high-contrast',
    dark: 'github-dark-high-contrast',
  },
  defaultColor: false,
  transformers: [codeMetadataTransformer],
};

/** Remark and rehype plugins shared by the Astro build and the V3 content pipeline. */
export const markdownPlugins: UnifiedProcessorOptions = {
  remarkPlugins: [
    remarkDirective,
    remarkHackmdCompatibility,
    [remarkGfm, { singleTilde: false }],
    remarkMath,
    remarkGemoji,
    remarkDefinitionList,
  ],
  rehypePlugins: [
    [
      rehypeKatex,
      {
        output: 'mathml',
        strict: 'ignore',
        throwOnError: false,
        trust: false,
      },
    ],
  ],
  remarkRehype: { handlers: defListHastHandlers },
};

export { MARKDOWN_LIMITS, markdownStructure, markdownTooComplex } from './limits.js';

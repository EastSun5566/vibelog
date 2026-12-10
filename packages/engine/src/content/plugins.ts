import { defListHastHandlers, remarkDefinitionList } from 'remark-definition-list';
import remarkDirective from 'remark-directive';
import remarkGemoji from 'remark-gemoji';
import remarkGfm from 'remark-gfm';
import type { Options as RemarkRehypeOptions } from 'remark-rehype';
import type { BundledTheme, ShikiTransformer } from 'shiki';
import type { PluggableList } from 'unified';
import { remarkHackmdCompatibility } from './hackmd-syntax.js';
import { rehypeKatex, remarkMath } from './math-plugins.js';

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

const codeMetadataTransformer: ShikiTransformer = {
  name: 'vibelog-code-metadata',
  pre(element) {
    const metadata = codeMetadata(this.options.meta?.__raw);
    if (metadata.start !== undefined) {
      this.addClassToHast(element, 'has-line-numbers');
      element.properties.dataLineStart = String(metadata.start);
    }
    if (metadata.wrap) this.addClassToHast(element, 'wrap-code');
  },
  line(element, line) {
    const metadata = codeMetadata(this.options.meta?.__raw);
    const displayLine = (metadata.start ?? 1) + line - 1;
    if (metadata.start !== undefined) element.properties.dataLineNumber = String(displayLine);
    if (metadata.highlights.has(displayLine)) this.addClassToHast(element, 'highlighted');
  },
};

/** Shiki settings of the content pipeline: themes by color scheme and code block metadata. */
export const markdownShikiConfig: {
  themes: Record<'light' | 'dark', BundledTheme>;
  transformers: ShikiTransformer[];
} = {
  themes: {
    light: 'github-light-high-contrast',
    dark: 'github-dark-high-contrast',
  },
  transformers: [codeMetadataTransformer],
};

/** Remark and rehype plugins of the content pipeline, around Shiki and the HTML output. */
export const markdownPlugins: {
  remarkPlugins: PluggableList;
  rehypePlugins: PluggableList;
  remarkRehype: RemarkRehypeOptions;
} = {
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

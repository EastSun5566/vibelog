import { createHash } from 'node:crypto';
import {
  createMarkdownProcessor,
  syntaxHighlightDefaults,
  type MarkdownRenderer,
} from '@astrojs/markdown-remark';
import { markdownPlugins, markdownShikiConfig } from '@vibelog/core/markdown-pipeline';
import type { Element, Root, RootContent } from 'hast';
import type { Heading } from './types.js';

const SAFE_SHIKI_STYLE = /^[\s;:#A-Za-z0-9-]+$/u;

// Shiki sets a `class` string on the elements it creates; other rehype plugins use `className`.
function classes(node: Element): string[] {
  const value = node.properties.className ?? node.properties.class;
  if (Array.isArray(value)) return value.map(String);
  return typeof value === 'string' ? value.split(/\s+/u).filter(Boolean) : [];
}

function hasClass(node: Element, name: string): boolean {
  return classes(node).includes(name);
}

/**
 * Moves Shiki's inline color styles into classes, so published pages need no inline styles.
 * Same class names as the V2 build, which did this with a regular expression after Astro.
 */
function rehypeSyntaxClasses(styles: Map<string, string>) {
  return () => (tree: Root) => {
    const convert = (node: Element) => {
      if (node.tagName === 'pre' || node.tagName === 'span') {
        const style = node.properties.style;
        if (typeof style === 'string' && style) {
          if (!SAFE_SHIKI_STYLE.test(style)) throw new Error('Unexpected Shiki style');
          const className = `syntax-style-${createHash('sha256').update(style).digest('hex').slice(0, 12)}`;
          styles.set(className, style);
          delete node.properties.style;
          // Updated in place: attribute order stays the same as the V2 output.
          const updated = [...classes(node), className];
          if (node.properties.className !== undefined) node.properties.className = updated;
          else node.properties.class = updated.join(' ');
        }
      }
      for (const child of node.children) if (child.type === 'element') convert(child);
    };
    const visit = (node: Root | RootContent) => {
      if (node.type === 'element' && node.tagName === 'pre' && hasClass(node, 'astro-code')) {
        convert(node);
        return;
      }
      if ('children' in node) for (const child of node.children) visit(child);
    };
    visit(tree);
  };
}

export interface RenderedMarkdown {
  html: string;
  headings: Heading[];
}

export interface MarkdownPipeline {
  render(markdown: string): Promise<RenderedMarkdown>;
  /** CSS for every syntax class seen so far, sorted for stable output. */
  syntaxCss(): string;
}

/** The audited V2 Markdown pipeline, run once at import time instead of inside an Astro build. */
export async function createMarkdownPipeline(): Promise<MarkdownPipeline> {
  const styles = new Map<string, string>();
  const renderer: MarkdownRenderer = await createMarkdownProcessor({
    ...markdownPlugins,
    rehypePlugins: [...(markdownPlugins.rehypePlugins ?? []), rehypeSyntaxClasses(styles)],
    shikiConfig: markdownShikiConfig,
    syntaxHighlight: syntaxHighlightDefaults,
    gfm: true,
    smartypants: true,
  });
  return {
    async render(markdown) {
      const result = await renderer.render(markdown);
      return {
        html: result.code,
        headings: result.metadata.headings.map(({ depth, slug, text }) => ({ depth, slug, text })),
      };
    },
    syntaxCss() {
      return [...styles]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([className, style]) => `.${className}{${style}}`)
        .join('\n');
    },
  };
}

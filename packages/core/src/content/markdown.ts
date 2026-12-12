import { createHash } from 'node:crypto';
import GithubSlugger from 'github-slugger';
import type { Element, ElementContent, Root, RootContent } from 'hast';
import rehypePele from 'rehype-pele';
import rehypeRaw from 'rehype-raw';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import remarkSmartypants from 'remark-smartypants';
import {
  createHighlighter,
  type BundledLanguage,
  type BundledTheme,
  type HighlighterGeneric,
  type ShikiTransformer,
} from 'shiki';
import { unified } from 'unified';
import rehypeShikiFromHighlighter from '@shikijs/rehype/core';
import { rehypeCleanDiagrams } from './diagrams.js';
import { markdownPlugins, markdownShikiConfig } from './plugins.js';
import type { Heading } from './types.js';

/** Class on every highlighted code block; designs and platform CSS style code through it. */
export const CODE_BLOCK_CLASS = 'vibe-code';

const SAFE_SHIKI_STYLE = /^[\s;:#A-Za-z0-9-]+$/u;

// Shiki sets a `class` string on the elements it creates; other rehype plugins use `className`.
function classes(node: Element): string[] {
  const value = node.properties.className ?? node.properties.class;
  if (Array.isArray(value)) return value.map(String);
  return typeof value === 'string' ? value.split(/\s+/u).filter(Boolean) : [];
}

function isElement(node: RootContent | ElementContent | Root): node is Element {
  return node.type === 'element';
}

type Highlighter = HighlighterGeneric<BundledLanguage, BundledTheme>;

/**
 * Highlights fenced code with Shiki (`@shikijs/rehype`): `<pre><code class="language-x">` becomes
 * Shiki's dual-theme `<pre>`, with the shared code-metadata transformer (line numbers, highlights,
 * wrapping). Languages load on first use; unknown ones render as plain text, as in V2. Same markup
 * as V2's Astro build apart from the block class, so posts look the same. Runs after rehype-katex,
 * so math blocks are already MathML.
 */
function rehypeShiki(highlighter: Highlighter) {
  const blockClass: ShikiTransformer = {
    name: 'vibelog-code-block',
    pre(node) {
      const value = classes(node).join(' ').replace(/shiki/gu, CODE_BLOCK_CLASS);
      node.properties.class = value;
      node.properties.dataLanguage = this.options.lang;
      // V2 added this through Astro; kept so the syntax CSS classes stay identical.
      node.properties.style = `${String(node.properties.style ?? '')}; overflow-x: auto;`;
    },
  };
  const highlight = rehypeShikiFromHighlighter(highlighter, {
    themes: markdownShikiConfig.themes,
    defaultColor: false,
    lazy: true,
    defaultLanguage: 'plaintext',
    fallbackLanguage: 'plaintext',
    transformers: [blockClass, ...markdownShikiConfig.transformers],
  });

  type Arguments = Parameters<typeof highlight>;
  return () => async (tree: Root, file: Arguments[1]) => {
    // Called directly, not by unified: the plugin returns its pending lazy loads as a promise.
    await highlight(tree, file, () => undefined);
    // The plugin puts Shiki's root in place of each block; the walks after it expect elements.
    const flatten = (node: Root | Element) => {
      // Typed as element content by hast, but at run time a Shiki root.
      node.children = node.children.flatMap((child) => {
        const value = child as RootContent | Root;
        return value.type === 'root' ? value.children : [value];
      }) as typeof node.children;
      for (const child of node.children) if (isElement(child)) flatten(child);
    };
    flatten(tree);
  };
}

/**
 * Gives every heading an id from its text with GitHub's slugger (deduplicated per document) and
 * collects the outline. Text inside nested elements, including MathML annotations, counts, as in
 * V2.
 */
function rehypeHeadingIds(headings: Heading[]) {
  return () => (tree: Root) => {
    const slugger = new GithubSlugger();
    const textOf = (node: Element): string => {
      let text = '';
      for (const child of node.children) {
        if (child.type === 'text') text += child.value;
        else if (child.type === 'raw' && !/^\n?<.*>\n?$/u.test(child.value)) text += child.value;
        else if (isElement(child)) text += textOf(child);
      }
      return text;
    };
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (!isElement(child)) continue;
        const depth = /^h([1-6])$/u.exec(child.tagName)?.[1];
        if (depth) {
          const text = textOf(child);
          if (typeof child.properties.id !== 'string') child.properties.id = slugger.slug(text);
          headings.push({ depth: Number(depth), slug: String(child.properties.id), text });
        }
        visit(child);
      }
    };
    visit(tree);
  };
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
      for (const child of node.children) if (isElement(child)) convert(child);
    };
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (!isElement(child)) continue;
        if (child.tagName === 'pre' && classes(child).includes(CODE_BLOCK_CLASS)) convert(child);
        else visit(child);
      }
    };
    visit(tree);
  };
}

let highlighterPromise: Promise<Highlighter> | undefined;

/** One Shiki instance per process: themes are fixed and languages load on first use. */
function sharedHighlighter(): Promise<Highlighter> {
  highlighterPromise ??= createHighlighter({
    themes: Object.values(markdownShikiConfig.themes),
    langs: [],
  });
  return highlighterPromise;
}

/**
 * Bump when the same Markdown would render differently: a plugin, its options, Shiki or KaTeX
 * changed. Part of the key of every cached post (`createContentSnapshot`'s `cache`).
 */
export const MARKDOWN_PIPELINE_VERSION = 'markdown-4';

export interface RenderedMarkdown {
  html: string;
  headings: Heading[];
  /** The syntax classes this post uses, by class name. */
  syntaxStyles: Record<string, string>;
}

/** CSS for syntax classes, sorted for stable output. */
export function syntaxCssOf(styles: ReadonlyMap<string, string>): string {
  return [...styles]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([className, style]) => `.${className}{${style}}`)
    .join('\n');
}

export interface MarkdownPipeline {
  render(markdown: string): Promise<RenderedMarkdown>;
  /** CSS for every syntax class seen so far, sorted for stable output. */
  syntaxCss(): string;
}

/**
 * The V2 Markdown pipeline (same plugins, same order, same output), plus Mermaid diagrams, which
 * V2 showed as code. Assembled from unified, remark and rehype directly and run once at import
 * time:
 * parse → GFM → smartypants → shared remark plugins → HTML tree → shared rehype plugins (KaTeX as
 * MathML) → Mermaid diagrams (pele) → Shiki → syntax classes → heading ids → raw HTML → string.
 */
export async function createMarkdownPipeline(): Promise<MarkdownPipeline> {
  const styles = new Map<string, string>();
  const highlighter = await sharedHighlighter();
  return {
    async render(markdown) {
      const headings: Heading[] = [];
      const used = new Map<string, string>();
      const file = await unified()
        .use(remarkParse)
        // V2 applied GFM twice: Astro's default, then the shared list's `singleTilde: false`.
        .use(remarkGfm)
        .use(remarkSmartypants)
        .use(markdownPlugins.remarkPlugins)
        .use(remarkRehype, {
          allowDangerousHtml: true,
          passThrough: [],
          ...markdownPlugins.remarkRehype,
        })
        .use(markdownPlugins.rehypePlugins)
        // Before Shiki, which would highlight Mermaid blocks as code.
        .use(rehypePele)
        .use(rehypeCleanDiagrams)
        .use(rehypeShiki(highlighter))
        .use(rehypeSyntaxClasses(used))
        .use(rehypeHeadingIds(headings))
        .use(rehypeRaw)
        .use(rehypeStringify, { allowDangerousHtml: true })
        .process(markdown);
      for (const [className, style] of used) styles.set(className, style);
      return { html: String(file.value), headings, syntaxStyles: Object.fromEntries(used) };
    },
    syntaxCss() {
      return syntaxCssOf(styles);
    },
  };
}

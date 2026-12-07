import { createHash } from 'node:crypto';
import { markdownPlugins, markdownShikiConfig } from '@vibelog/core/markdown-pipeline';
import GithubSlugger from 'github-slugger';
import type { Element, ElementContent, Root, RootContent } from 'hast';
import { toText } from 'hast-util-to-text';
import rehypeRaw from 'rehype-raw';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import remarkSmartypants from 'remark-smartypants';
import {
  bundledLanguages,
  createHighlighter,
  type BundledLanguage,
  type BundledTheme,
  type HighlighterGeneric,
  type ShikiTransformer,
} from 'shiki';
import { unified, type PluggableList } from 'unified';
import type { Heading } from './types.js';

/** Class on every highlighted code block; designs and platform CSS style code through it. */
export const CODE_BLOCK_CLASS = 'vibe-code';

const SAFE_SHIKI_STYLE = /^[\s;:#A-Za-z0-9-]+$/u;
const LANGUAGE_CLASS = /\blanguage-(\S+)/u;
/** Fenced blocks left for other plugins: `math` belongs to remark-math. */
const UNHIGHLIGHTED_LANGUAGES = new Set(['math']);
const PLAIN_LANGUAGES = new Set(['plaintext', 'plain', 'text', 'txt', 'ansi']);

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
 * Highlights fenced code with Shiki: `<pre><code class="language-x">` becomes Shiki's dual-theme
 * `<pre>`, with the shared code-metadata transformer (line numbers, highlights, wrapping).
 * Same markup as V2's Astro build apart from the block class, so posts look the same.
 */
function rehypeShiki(highlighter: Highlighter) {
  const transformers = markdownShikiConfig.transformers ?? [];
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

  return () => async (tree: Root) => {
    const blocks: { pre: Element; parent: Root | Element; code: Element; language: string }[] = [];
    const find = (node: Root | Element) => {
      for (const child of node.children) {
        if (!isElement(child)) continue;
        const code = child.children[0];
        if (
          child.tagName === 'pre' &&
          child.children.length === 1 &&
          code &&
          isElement(code) &&
          code.tagName === 'code'
        ) {
          const language = LANGUAGE_CLASS.exec(classes(code).join(' '))?.[1] ?? 'plaintext';
          if (!UNHIGHLIGHTED_LANGUAGES.has(language))
            blocks.push({ pre: child, parent: node, code, language });
          continue;
        }
        find(child);
      }
    };
    find(tree);

    for (const { pre, parent, code, language } of blocks) {
      const known = PLAIN_LANGUAGES.has(language) || language in bundledLanguages;
      // Unknown languages render as plain text, as in V2.
      const lang = known ? language : 'plaintext';
      if (!PLAIN_LANGUAGES.has(lang) && !highlighter.getLoadedLanguages().includes(lang))
        await highlighter.loadLanguage(lang as BundledLanguage);
      const meta = (code.data as { meta?: string } | undefined)?.meta ?? code.properties.metastring;
      const root = highlighter.codeToHast(
        toText(code, { whitespace: 'pre' }).replace(/(?:\r\n|\r|\n)$/u, ''),
        {
          lang,
          themes: markdownShikiConfig.themes as Record<string, BundledTheme>,
          defaultColor: false,
          meta: typeof meta === 'string' && meta ? { __raw: meta } : undefined,
          transformers: [blockClass, ...transformers],
        },
      );
      const replacement = root.children[0];
      const index = parent.children.indexOf(pre);
      if (replacement && isElement(replacement) && index !== -1)
        parent.children[index] = replacement;
    }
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
    themes: Object.values(markdownShikiConfig.themes ?? {}) as BundledTheme[],
    langs: [],
  });
  return highlighterPromise;
}

/**
 * Bump when the same Markdown would render differently: a plugin, its options, Shiki or KaTeX
 * changed. Part of the key of every cached post (`createContentSnapshot`'s `cache`).
 */
export const MARKDOWN_PIPELINE_VERSION = 'markdown-1';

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
 * The V2 Markdown pipeline (same plugins, same order, same output), assembled from unified,
 * remark and rehype directly and run once at import time:
 * parse → GFM → smartypants → shared remark plugins → HTML tree → Shiki → shared rehype plugins
 * (KaTeX as MathML) → syntax classes → heading ids → raw HTML → string.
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
        .use((markdownPlugins.remarkPlugins ?? []) as PluggableList)
        .use(remarkRehype, {
          allowDangerousHtml: true,
          passThrough: [],
          ...markdownPlugins.remarkRehype,
        })
        .use(rehypeShiki(highlighter))
        .use((markdownPlugins.rehypePlugins ?? []) as PluggableList)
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

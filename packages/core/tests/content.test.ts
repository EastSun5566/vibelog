import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Element, Root } from 'hast';
import { parseFragment, serialize } from 'parse5';
import { beforeAll, describe, expect, it } from 'vitest';
import { createContentSnapshot, readSourceArtifact } from '../src/content/index.js';
import type { ContentSnapshot } from '../src/content/index.js';
import { CODE_BLOCK_CLASS } from '../src/content/markdown.js';

const fixtures = join(import.meta.dirname, '..', 'fixtures');

/** Re-serializes HTML so attribute quoting and whitespace between blocks do not matter. */
function normalize(html: string): string {
  return serialize(parseFragment(html.trim())).replace(/>\s+</gu, '><');
}

let snapshot: ContentSnapshot;
beforeAll(async () => {
  snapshot = await createContentSnapshot(await readSourceArtifact(join(fixtures, 'source')), {
    createdAt: '2026-01-01T00:00:00.000Z',
  });
}, 60_000);

describe('content snapshot', () => {
  it('renders every article exactly as the V2 Astro build did', async () => {
    const golden = join(fixtures, 'golden', 'articles');
    const names = (await readdir(golden)).sort();
    expect(names.length).toBe(snapshot.posts.length);
    for (const name of names) {
      const post = snapshot.posts.find((item) => `${item.slug}.html` === name);
      expect(post, name).toBeDefined();
      const expected = await readFile(join(golden, name), 'utf8');
      // The golden file is the article wrapper; its children are the Markdown output.
      // V3's only intended change: code blocks are `vibe-code` instead of Astro's `astro-code`.
      const inner = expected
        .replace(/^<div[^>]*>/u, '')
        .replace(/<\/div>\s*$/u, '')
        .replaceAll('astro-code', CODE_BLOCK_CLASS);
      expect(normalize(post?.html ?? ''), name).toBe(normalize(inner));
    }
  });

  it('produces the same syntax classes as the V2 build', async () => {
    const golden = await readFile(join(fixtures, 'golden', 'syntax.css'), 'utf8');
    expect(snapshot.syntaxCss).toBe(golden);
  });

  it('is deterministic and content-addressed', async () => {
    const again = await createContentSnapshot(await readSourceArtifact(join(fixtures, 'source')), {
      createdAt: '2027-01-01T00:00:00.000Z',
    });
    expect(again.id).toBe(snapshot.id);
  });

  it('extracts headings, text and reading time', () => {
    const post = snapshot.posts.find((item) => item.slug === 'code-and-math');
    expect(post?.headings.map((heading) => heading.slug)).toContain('安裝-install');
    expect(post?.text).toContain('This post mixes Chinese and English.');
    expect(post?.text).not.toContain('\\int');
    expect(post?.readingTimeMinutes).toBeGreaterThanOrEqual(1);
    expect(snapshot.posts[0]?.slug).toBe('code-and-math');
  });

  it('keeps raw HTML and dangerous links inert', () => {
    const post = snapshot.posts.find((item) => item.slug === 'long-title');
    expect(post?.html).not.toContain('<script');
    expect(post?.html).not.toContain('javascript:');
  });
});

describe('Markdown pipeline', () => {
  it('highlights known languages and renders unknown ones as plain text', async () => {
    const { createMarkdownPipeline } = await import('../src/content/markdown.js');
    const pipeline = await createMarkdownPipeline();
    const { html } = await pipeline.render('```nope-lang\nx\n```\n');
    expect(html).toContain('data-language="plaintext"');
  });

  it('draws Mermaid blocks as diagrams and keeps the ones pele cannot draw as code', async () => {
    const { createMarkdownPipeline } = await import('../src/content/markdown.js');
    const pipeline = await createMarkdownPipeline();
    const drawn = await pipeline.render('```mermaid\ngraph TD; A-->B\n```\n');
    expect(drawn.html).toMatch(/^<svg [^>]*class="pele pele-flowchart"/u);
    expect(drawn.html).not.toContain('<pre');
    const broken = await pipeline.render('```mermaid\nnot a diagram\n```\n');
    expect(broken.html).not.toContain('<svg');
    expect(broken.html).toContain('data-language="mermaid"');
  });

  it('removes active SVG from a diagram even if pele were to draw it', async () => {
    const { rehypeCleanDiagrams } = await import('../src/content/diagrams.js');
    const element = (tagName: string, properties = {}, children: Element[] = []): Element => ({
      type: 'element',
      tagName,
      properties,
      children,
    });
    const diagram = element('svg', { className: ['pele'] }, [
      element('script'),
      element('foreignObject', {}, [element('div')]),
      element('rect', { onClick: 'alert(1)', width: '4' }),
      element('a', { href: 'javascript:alert(1)', target: '_blank' }, [element('text')]),
      element('image', { href: 'https://example.com/x.png' }),
    ]);
    const other = element('svg', {}, [element('script')]);
    const tree: Root = { type: 'root', children: [diagram, other] };
    rehypeCleanDiagrams()(tree);
    expect(diagram.children).toEqual([
      element('rect', { width: '4' }),
      element('a', { target: '_blank' }, [element('text')]),
      element('image', { href: 'https://example.com/x.png' }),
    ]);
    // Only diagrams are cleaned; any other SVG is left for the page check to refuse.
    expect(other.children).toEqual([element('script')]);
  });

  it('keeps diagram labels as text and drops links with executable schemes', async () => {
    const { createMarkdownPipeline } = await import('../src/content/markdown.js');
    const pipeline = await createMarkdownPipeline();
    const { html } = await pipeline.render(
      '```mermaid\ngraph TD\n  A["<img src=x onerror=alert(1)>"] --> B["<script>alert(1)</script>"]\n' +
        '  click A "javascript:alert(1)"\n  click B "https://example.com/"\n```\n',
    );
    expect(html).toContain('<svg');
    expect(html).not.toMatch(/<(?:img|script)|onerror=|javascript:/iu);
    expect(html).toContain('href="https://example.com/"');
  });
});

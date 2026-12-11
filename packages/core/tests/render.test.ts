import { parse, parseFragment, serialize } from 'parse5';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import { compileDesign } from '../src/renderer/compile-design.js';
import { CONTENT_SECURITY_POLICY } from '../src/renderer/head.js';
import type { RenderPageInput } from '../src/renderer/render-page.js';
import { createRenderer } from '../src/renderer/renderer.js';
import { checkDocument } from '../src/security/document.js';
import { createRouteManifest, findRoute, type SiteRoute } from '../src/routes/manifest.js';
import { DiagnosticError } from '../src/shared/diagnostics.js';
import { SITE, fixtureSnapshot } from './helpers.js';

// The production path: design work runs in render processes.
const renderer = createRenderer();
const renderPage = (input: RenderPageInput) => renderer.renderPage(input);
afterAll(() => renderer.close());

let content: ContentSnapshot;
let design: DesignWorkspace;
let routes: SiteRoute[];

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  routes = createRouteManifest(content).routes;
}, 60_000);

function route(path: string): SiteRoute {
  const found = findRoute({ routes }, path);
  if (!found) throw new Error(`No route ${path}`);
  return found;
}

function withFiles(files: Record<string, string | undefined>): DesignWorkspace {
  const next: Record<string, string> = { ...design.files };
  for (const [path, value] of Object.entries(files)) {
    if (value === undefined) Reflect.deleteProperty(next, path);
    else next[path] = value;
  }
  return { files: next };
}

async function diagnosticsOf(promise: Promise<unknown>): Promise<string[]> {
  try {
    await promise;
    return [];
  } catch (cause) {
    if (cause instanceof DiagnosticError) return cause.diagnostics.map((item) => item.code);
    throw cause;
  }
}

describe('route manifest', () => {
  it('keeps the V2 public URLs', () => {
    expect(routes.map((item) => item.path)).toEqual([
      '/',
      '/blog/',
      '/blog/code-and-math/',
      '/blog/long-title/',
      '/blog/hackmd-compatibility/',
      '/blog/markdown-fidelity/',
      '/blog/second-post/',
      '/blog/first-post/',
      '/tags/',
      ...content.tags.map((tag) => `/tags/${tag.slug}/`),
      '/search/',
      '/404.html',
    ]);
    expect(findRoute({ routes }, '/blog/first-post')?.kind).toBe('post');
    expect(findRoute({ routes }, '/tags/%E6%95%B8%E5%AD%B8/')?.kind).toBe('tag');
    expect(findRoute({ routes }, '/blog/nope/')).toBeUndefined();
  });
});

describe('renderPage', () => {
  it('validates the default design', () => {
    const compiled = compileDesign(design);
    expect(compiled.diagnostics).toEqual([]);
    expect(compiled.design).not.toBeNull();
  });

  it('renders every route of the fixture blog', async () => {
    for (const item of routes) {
      const result = await renderPage({
        content,
        design,
        route: item,
        siteUrl: SITE,
        mode: 'production',
      });
      expect(result.html.startsWith('<!DOCTYPE html>'), item.path).toBe(true);
      expect(result.diagnostics, item.path).toEqual([]);
      // The policy comes right after the charset, before anything it governs.
      expect(result.html, item.path).toMatch(
        /<head>\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; [^"]+">\n/u,
      );
    }
  });

  it('places the trusted article, toc and metadata on post pages', async () => {
    const { html } = await renderPage({
      content,
      design,
      route: route('/blog/code-and-math/'),
      siteUrl: SITE,
      mode: 'production',
    });
    const post = content.posts.find((item) => item.slug === 'code-and-math');
    expect(html).toContain(serialize(parseFragment(post?.html ?? '')));
    expect(html).toContain(
      '<link rel="canonical" href="https://writer.example.com/blog/code-and-math/">',
    );
    expect(html).toContain('<a href="#%E5%AE%89%E8%A3%9D-install">安裝 Install</a>');
    expect(html).toContain('"@type":"BlogPosting"');
    expect(html).toContain('<time datetime="2025-03-02T08:30:00.000Z">2025-03-02</time>');
    expect(html).not.toContain('noindex');
  });

  it('renders the same document in preview and production apart from documented differences', async () => {
    for (const item of routes) {
      const production = (
        await renderPage({ content, design, route: item, siteUrl: SITE, mode: 'production' })
      ).html;
      const preview = (
        await renderPage({
          content,
          design,
          route: item,
          siteUrl: SITE,
          mode: 'preview',
          basePath: '/s/token/',
        })
      ).html;
      const normalize = (html: string) =>
        serialize(parse(html))
          .replace(/<meta name="robots" content="[^"]*">\n?/gu, '')
          .replace('\n<script type="module" src="/s/token/__vibe/preview.js"></script>', '')
          .replaceAll('="/s/token/', '="/');
      expect(normalize(preview), item.path).toBe(normalize(production));
      // The documented differences: noindex, the path prefix and the preview runtime.
      expect(preview).toContain('<meta name="robots" content="noindex, nofollow">');
      expect(preview).toContain('<script type="module" src="/s/token/__vibe/preview.js"></script>');
      expect(production).not.toContain('__vibe');
    }
  });

  it('keeps search results inside the preview and in the site language', async () => {
    const search = route('/search/');
    const production = (
      await renderPage({ content, design, route: search, siteUrl: SITE, mode: 'production' })
    ).html;
    const preview = (
      await renderPage({
        content,
        design,
        route: search,
        siteUrl: SITE,
        mode: 'preview',
        basePath: '/s/token/',
      })
    ).html;
    // zh-Hant would otherwise fall back to Pagefind's Simplified Chinese strings.
    expect(production).toContain('<pagefind-config lang="zh-TW" base-url="/">');
    expect(preview).toContain('<pagefind-config lang="zh-TW" base-url="/s/token/">');
    expect(preview).toContain('src="/s/token/pagefind/pagefind-component-ui.js"');
  });

  it('reports design errors instead of rendering them', async () => {
    const post = route('/blog/first-post/');
    const render = (files: Record<string, string | undefined>) =>
      diagnosticsOf(
        renderPage({
          content,
          design: withFiles(files),
          route: post,
          siteUrl: SITE,
          mode: 'production',
        }),
      );
    expect(await render({ 'templates/post.liquid': '<h1>{{ post.title }}</h1>' })).toContain(
      'route.required-component',
    );
    expect(
      await render({
        'templates/post.liquid':
          '<vibe-post-content></vibe-post-content><vibe-post-content></vibe-post-content>',
      }),
    ).toContain('route.required-component');
    expect(
      await render({ 'layout.liquid': '<main><vibe-post-content></vibe-post-content></main>' }),
    ).toContain('layout.outlet');
    expect(
      await render({
        'templates/post.liquid': '{{ post.body }}<vibe-post-content></vibe-post-content>',
      }),
    ).toContain('template.render');
    expect(
      await render({
        'templates/post.liquid': '{{ posts }}<vibe-post-content></vibe-post-content>',
      }),
    ).toContain('template.unknown-binding');
    expect(
      await render({
        'templates/post.liquid':
          '<vibe-pagination></vibe-pagination><vibe-post-content></vibe-post-content>',
      }),
    ).toContain('html.component-not-allowed');
    expect(
      await render({
        'templates/post.liquid': '<vibe-thing></vibe-thing><vibe-post-content></vibe-post-content>',
      }),
    ).toContain('html.component-not-allowed');
    expect(await render({ 'manifest.json': undefined })).toContain('manifest.missing');
    expect(
      await render({ 'styles/theme.css': 'body { background: url(https://evil.example/x) }' }),
    ).toContain('css.url-not-allowed');
    expect(await render({ 'scripts/app.js': 'alert(1)' })).toContain('workspace.invalid-path');
  });
});

describe('content security policy', () => {
  const page = (head: string) =>
    `<!DOCTYPE html><html><head><meta charset="utf-8">${head}</head><body><p>x</p></body></html>`;
  const platform = `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">`;
  const check = (head: string) =>
    checkDocument(page(head), {
      scripts: new Set(),
      stylesheets: new Set(),
      contentSecurityPolicy: CONTENT_SECURITY_POLICY,
    }).map((item) => item.message);

  it('runs no inline script, loads nothing from other hosts and allows no frames or forms', () => {
    expect(CONTENT_SECURITY_POLICY).toContain("default-src 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self' 'wasm-unsafe-eval';");
    const directives = CONTENT_SECURITY_POLICY.split('; ');
    // Inline code never runs; only validated `style` attributes are inline.
    expect(directives.filter((item) => item.includes("'unsafe-inline'"))).toEqual([
      "style-src-attr 'unsafe-inline'",
    ]);
    expect(CONTENT_SECURITY_POLICY).not.toContain("'unsafe-eval'");
    expect(CONTENT_SECURITY_POLICY).toContain("base-uri 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("form-action 'none'");
  });

  it('accepts only the platform policy, once', () => {
    expect(check(platform)).toEqual([]);
    expect(check('')).toEqual(['The page has no Content-Security-Policy']);
    expect(check(`${platform}${platform}`)).toEqual([
      'Content-Security-Policy that the platform did not add',
    ]);
    expect(
      check(`${platform}<meta http-equiv="content-security-policy" content="default-src *">`),
    ).toEqual(['Content-Security-Policy that the platform did not add']);
    expect(check(`${platform}<meta http-equiv="refresh" content="0;url=/x">`)).toEqual([
      '<meta> that the platform did not add',
    ]);
  });
});

describe('diagrams in a page', () => {
  const check = (body: string) =>
    checkDocument(
      `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}"></head><body>${body}</body></html>`,
      {
        scripts: new Set(),
        stylesheets: new Set(),
        contentSecurityPolicy: CONTENT_SECURITY_POLICY,
      },
    ).map((item) => item.message);
  const diagram = (inner: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" class="pele pele-flowchart" viewBox="0 0 10 10">${inner}</svg>`;

  it('accepts a diagram of static SVG, with its title, links and images', () => {
    expect(
      check(
        diagram(
          '<title>Flow</title><defs><linearGradient id="g"><stop offset="0"></stop></linearGradient></defs>' +
            '<g class="pele-node"><rect style="rx:4px"></rect><text><tspan>A</tspan></text></g>' +
            '<a href="https://example.com/" target="_blank" rel="noopener"><path d="M0,0"></path></a>' +
            '<image href="https://example.com/x.png"></image>',
        ),
      ),
    ).toEqual([]);
  });

  it('refuses SVG that is not a diagram, and anything active inside one', () => {
    expect(check('<svg><rect></rect></svg>')).toEqual(['<svg> is not allowed']);
    expect(check(diagram('<script>alert(1)</script>'))).toEqual([
      '<script> is not allowed in a diagram',
    ]);
    expect(check(diagram('<foreignObject><div>x</div></foreignObject>'))).toEqual([
      '<foreignObject> is not allowed in a diagram',
      '<div> is not allowed in a diagram',
    ]);
    expect(check(diagram('<style>*{}</style><use href="#x"></use>'))).toEqual([
      '<style> is not allowed in a diagram',
      '<use> is not allowed in a diagram',
    ]);
    expect(check(diagram('<rect onclick="alert(1)"></rect>'))).toEqual(['Event handler onclick']);
    expect(check(diagram('<a href="javascript:alert(1)"><text>x</text></a>'))).toEqual([
      'Unsafe URL in href',
    ]);
  });
});

describe('design markup security', () => {
  const post = () => route('/blog/first-post/');
  const attack = async (markup: string) =>
    diagnosticsOf(
      renderPage({
        content,
        design: withFiles({
          'templates/post.liquid': `${markup}<vibe-post-content></vibe-post-content>`,
        }),
        route: post(),
        siteUrl: SITE,
        mode: 'production',
      }),
    );

  it.each([
    ['<script>alert(1)</script>', 'html.element-not-allowed'],
    ['<img src=x onerror=alert(1)>', 'html.attribute-not-allowed'],
    ['<a href="javascript:alert(1)">x</a>', 'html.url-not-allowed'],
    ['<a href=" jav&#x09;ascript:alert(1)">x</a>', 'html.url-not-allowed'],
    ['<a href="//evil.example/">x</a>', 'html.url-not-allowed'],
    ['<img src="https://evil.example/pixel.png" alt="">', 'html.url-not-allowed'],
    ['<iframe src="/"></iframe>', 'html.element-not-allowed'],
    ['<form action="/"><input name=q></form>', 'html.element-not-allowed'],
    ['<style>body{display:none}</style>', 'html.element-not-allowed'],
    ['<svg><script>alert(1)</script></svg>', 'html.element-not-allowed'],
    ['<math><mi>x</mi></math>', 'html.element-not-allowed'],
    ['<base href="https://evil.example/">', 'html.element-not-allowed'],
    [
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      'html.element-not-allowed',
    ],
    ['<div data-pagefind-body>fake</div>', 'html.attribute-not-allowed'],
    ['<div data-vibe-trusted>fake</div>', 'html.attribute-not-allowed'],
    ['<p style="background:url(https://evil.example/x)">x</p>', 'css.url-not-allowed'],
    ['<vibe-toc onclick="alert(1)"></vibe-toc>', 'html.attribute-not-allowed'],
    ['<vibe-toc><script>alert(1)</script></vibe-toc>', 'html.component-children'],
    ['<template><script>alert(1)</script></template>', 'html.element-not-allowed'],
  ])('rejects %s', async (markup, code) => {
    expect(await attack(markup)).toContain(code);
  });

  it('keeps escaped template values inert', async () => {
    // Snapshots are immutable and identified by id; a changed snapshot gets a new id.
    const hostile = {
      ...content,
      id: `${content.id}-hostile`,
      site: { ...content.site, title: '"><script>alert(1)</script>' },
    };
    const { html } = await renderPage({
      content: hostile,
      design,
      route: post(),
      siteUrl: SITE,
      mode: 'production',
    });
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('rejects nesting that a browser would re-parse differently', async () => {
    const codes = await diagnosticsOf(
      renderPage({
        content,
        design: withFiles({
          'templates/post.liquid': '<p><vibe-post-content></vibe-post-content></p>',
        }),
        route: post(),
        siteUrl: SITE,
        mode: 'production',
      }),
    );
    expect(codes).toContain('html.unstable-nesting');
  });
});

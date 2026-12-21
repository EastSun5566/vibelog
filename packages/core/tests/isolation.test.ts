import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import { workspaceHash } from '../src/design/workspace.js';
import { createRenderer } from '../src/renderer/renderer.js';
import { ENGINE_ROOT, RenderProcessPool } from '../src/renderer/process-pool.js';
import { createRouteManifest, findRoute, type SiteRoute } from '../src/routes/manifest.js';
import { DiagnosticError, type Diagnostic } from '../src/shared/diagnostics.js';
import { SITE, fixtureSnapshot } from './helpers.js';

let content: ContentSnapshot;
let design: DesignWorkspace;
let post: SiteRoute;

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  const found = findRoute(createRouteManifest(content), '/blog/first-post/');
  if (!found) throw new Error('fixture route missing');
  post = found;
}, 60_000);

const withFiles = (files: Record<string, string>): DesignWorkspace => ({
  files: { ...design.files, ...files },
});

async function failure(promise: Promise<unknown>): Promise<Diagnostic[]> {
  try {
    await promise;
  } catch (cause) {
    if (cause instanceof DiagnosticError) return cause.diagnostics;
    throw cause;
  }
  throw new Error('expected a DiagnosticError');
}

describe('render process pool', () => {
  it('kills a stuck render process and keeps serving', async () => {
    // The production timeout: the job after the kill also runs under it, in a process that has
    // just started, which took more than 500 ms on a busy CI runner.
    const pool = new RenderProcessPool({ size: 1, timeoutMs: 2_000 });
    try {
      const stuck = await pool.run({ kind: 'spin', ms: 60_000 });
      expect(stuck).toMatchObject({ ok: false, diagnostics: [{ code: 'render.timeout' }] });
      const next = await pool.run({
        kind: 'compile',
        hash: workspaceHash(design),
        files: design.files,
      });
      // The whole result, so a failure shows its diagnostics.
      expect(next).toMatchObject({ ok: true });
    } finally {
      await pool.close();
    }
  }, 30_000);

  it('stops a render process that exceeds its heap limit', async () => {
    const pool = new RenderProcessPool({ size: 1, timeoutMs: 20_000, maxHeapMb: 32 });
    try {
      const result = await pool.run({ kind: 'allocate' });
      expect(result).toMatchObject({ ok: false, diagnostics: [{ code: 'render.out-of-memory' }] });
    } finally {
      await pool.close();
    }
  }, 30_000);

  it('refuses work beyond its queue instead of growing without bound', async () => {
    const pool = new RenderProcessPool({ size: 1, timeoutMs: 1_000, maxQueue: 1 });
    try {
      const running = pool.run({ kind: 'spin', ms: 60_000 });
      // The first job is taken by the process at once; fill the queue behind it.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const queued = pool.run({ kind: 'spin', ms: 10 });
      const refused = await pool.run({ kind: 'spin', ms: 10 });
      expect(refused).toMatchObject({ ok: false, diagnostics: [{ code: 'render.busy' }] });
      await Promise.all([running, queued]);
    } finally {
      await pool.close();
    }
  }, 30_000);

  it('sandboxes design code: no files outside its own code, network, processes, env or eval', async () => {
    const pool = new RenderProcessPool({ size: 1, timeoutMs: 10_000 });
    try {
      // The repository root is outside the engine package: the app, .env files and user data
      // live there.
      const result = await pool.run({
        kind: 'sandbox-check',
        readablePath: join(ENGINE_ROOT, '..', '..', 'package.json'),
      });
      expect(result).toEqual({
        ok: true,
        sandbox: {
          readFile: false,
          writeFile: false,
          network: false,
          childProcess: false,
          environment: false,
          codeFromStrings: false,
        },
      });
    } finally {
      await pool.close();
    }
  }, 30_000);

  it('neither keeps its parent alive when idle nor lets it exit while closing', () => {
    // Vitest keeps its own event loop alive, so this runs in a plain Node process.
    const pool = pathToFileURL(join(ENGINE_ROOT, 'src', 'renderer', 'process-pool.ts')).href;
    const script = `
      import { RenderProcessPool } from ${JSON.stringify(pool)};
      const closed = new RenderProcessPool({ size: 1 });
      await closed.run({ kind: 'spin', ms: 1 });
      await closed.close();
      const idle = new RenderProcessPool({ size: 1 });
      await idle.run({ kind: 'spin', ms: 1 });
      console.log('ok');
    `;
    const hooks = pathToFileURL(join(ENGINE_ROOT, 'src', 'renderer', 'source-hooks.mjs')).href;
    const output = execFileSync(
      process.execPath,
      ['--import', hooks, '--input-type=module', '-e', script],
      {
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    expect(output.trim()).toBe('ok');
  }, 30_000);

  it('refuses work after close', async () => {
    const pool = new RenderProcessPool({ size: 1 });
    await pool.close();
    await expect(pool.run({ kind: 'spin', ms: 1 })).rejects.toThrow('closed');
  });
});

describe('renderer', () => {
  const renderer = createRenderer();
  afterAll(() => renderer.close());

  it('reuses checked designs and finished pages, keyed by everything that changes output', async () => {
    const isolated = createRenderer();
    try {
      const input = { content, design, route: post, siteUrl: SITE, mode: 'production' as const };
      const first = await isolated.renderPage(input);
      const again = await isolated.renderPage(input);
      expect(again.html).toBe(first.html);
      await isolated.renderPage({ ...input, mode: 'preview', basePath: '/s/a/' });
      await isolated.renderPage({ ...input, mode: 'preview', basePath: '/s/b/' });
      await isolated.renderPage({ ...input, siteUrl: 'https://other.example.com' });
      expect(isolated.stats()).toMatchObject({ pageHits: 1, pageMisses: 4, designMisses: 1 });
      const edited = withFiles({
        'styles/theme.css': `${design.files['styles/theme.css'] ?? ''}\nbody{margin:0}`,
      });
      const changed = await isolated.renderPage({ ...input, design: edited });
      expect(changed.html).not.toBe(first.html);
      expect(isolated.stats().designMisses).toBe(2);
    } finally {
      await isolated.close();
    }
  });

  it('fails a render that runs over the time limit and does not cache the failure', async () => {
    const slow = createRenderer({ timeoutMs: 1 });
    try {
      const diagnostics = await failure(
        slow.renderPage({ content, design, route: post, siteUrl: SITE, mode: 'preview' }),
      );
      expect(diagnostics[0]).toMatchObject({ code: 'render.timeout', route: '/blog/first-post/' });
      expect(slow.stats().designMisses).toBe(1);
      await failure(
        slow.renderPage({ content, design, route: post, siteUrl: SITE, mode: 'preview' }),
      );
      expect(slow.stats().designMisses).toBe(2);
    } finally {
      await slow.close();
    }
  });

  it('points template syntax errors at the file, line and column', async () => {
    const { diagnostics } = await renderer.compile(
      withFiles({ 'templates/post.liquid': '<article>\n  {% if %}\n</article>' }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'template.syntax', path: 'templates/post.liquid', line: 2 }),
    );
  });

  it('points render errors inside partials at the partial', async () => {
    const diagnostics = await failure(
      renderer.renderPage({
        content,
        design: withFiles({
          'templates/post.liquid':
            '<vibe-post-content></vibe-post-content>{% render "components/extra.liquid", post: post %}',
          'components/extra.liquid': '<p>\n{{ post.subtitle }}</p>',
        }),
        route: post,
        siteUrl: SITE,
        mode: 'preview',
      }),
    );
    expect(diagnostics[0]).toMatchObject({
      code: 'template.render',
      path: 'components/extra.liquid',
      line: 2,
      route: '/blog/first-post/',
    });
  });

  it('points CSS problems at the line and column of the stylesheet', async () => {
    const { diagnostics } = await renderer.compile(
      withFiles({
        'styles/theme.css':
          'body { color: red }\n\n.hero {\n  background: url(https://evil.example/x.png);\n}',
      }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'css.url-not-allowed', path: 'styles/theme.css', line: 4 }),
    );
  });

  it('checks a lone stylesheet in a render process, with the design CSS policy', async () => {
    const accepted = await renderer.checkStylesheet(
      ':root { --accent: #c2410c; }\nbody{color:red}',
    );
    expect(accepted.diagnostics).toEqual([]);
    expect(accepted.css).toContain('--accent');
    for (const css of [
      'body { background: url(https://example.com/x.png); }',
      '@import "https://example.com/x.css";',
    ]) {
      const refused = await renderer.checkStylesheet(css);
      expect(refused.css).toBeNull();
      expect(refused.diagnostics.length).toBeGreaterThan(0);
    }
  });

  it('lists the words a design adds in a render process', async () => {
    expect(
      await renderer.writerText({
        ...(await loadBundledDesign()),
        files: { 'a.liquid': '<p>Hello</p>{{ post.title | upcase }}' },
      }),
    ).toEqual([
      { kind: 'literal-text', path: 'a.liquid', text: 'Hello' },
      { kind: 'rewrite-filter', path: 'a.liquid', text: 'post.title | upcase' },
    ]);
  });

  it('measures readability in a render process (ADR-040)', async () => {
    const design = await loadBundledDesign();
    const clean = await renderer.readability(design, 'zh-TW');
    expect(clean.issues).toEqual([]);
    expect(clean.checked.length).toBeGreaterThan(0);
    const css = (design.files['styles/theme.css'] ?? '').replace(
      '--muted: #59636e',
      '--muted: #b0b0b0',
    );
    const { issues } = await renderer.readability(
      { ...design, files: { ...design.files, 'styles/theme.css': css } },
      'en',
    );
    expect(issues.map((issue) => [issue.code, issue.token])).toEqual([
      ['readability.contrast', '--muted'],
      ['readability.contrast', '--muted'],
    ]);
  });

  it('quotes the offending tag for markup problems', async () => {
    const diagnostics = await failure(
      renderer.renderPage({
        content,
        design: withFiles({
          'templates/post.liquid':
            '<vibe-post-content></vibe-post-content><img src="https://evil.example/p.png" alt="">',
        }),
        route: post,
        siteUrl: SITE,
        mode: 'preview',
      }),
    );
    expect(diagnostics[0]).toMatchObject({
      code: 'html.url-not-allowed',
      path: 'templates/post.liquid',
      excerpt: '<img src="https://evil.example/p.png" alt>',
    });
  });
});

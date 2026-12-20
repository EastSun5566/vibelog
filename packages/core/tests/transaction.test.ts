import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContentSnapshot } from '../src/content/index.js';
import {
  applyWorkspaceChanges,
  listWorkspaceFiles,
  readWorkspaceFile,
  type WorkspaceChange,
} from '../src/design/changes.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { workspaceHash, type DesignWorkspace } from '../src/design/workspace.js';
import { createRenderer } from '../src/renderer/renderer.js';
import { createRouteManifest } from '../src/routes/manifest.js';
import {
  applyTransaction,
  initialWorkspaceState,
  representativeRoutes,
  type WorkspaceState,
} from '../src/workspace/transaction.js';
import { SITE, fixtureSnapshot } from './helpers.js';

const renderer = createRenderer();
afterAll(() => renderer.close());

let content: ContentSnapshot;
let design: DesignWorkspace;
let start: WorkspaceState;

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  start = initialWorkspaceState(design);
}, 60_000);

const apply = (changes: WorkspaceChange[], state = start, expectedSequence = state.sequence) =>
  applyTransaction({
    state,
    input: { expectedSequence, changes },
    renderer,
    content,
    siteUrl: SITE,
  });

describe('workspace changes', () => {
  it('lists and reads files', () => {
    const files = listWorkspaceFiles(design);
    expect(files.map((file) => file.path)).toContain('layout.liquid');
    expect(files.map((file) => file.path)).toEqual([...files.map((file) => file.path)].sort());
    expect(readWorkspaceFile(design, 'layout.liquid')).toContain('<vibe-outlet>');
    expect(readWorkspaceFile(design, 'nope.liquid')).toBeNull();
    expect(readWorkspaceFile(design, '__proto__')).toBeNull();
  });

  it('replaces exactly one match and keeps replacement text literal', () => {
    const result = applyWorkspaceChanges(design, [
      { type: 'replace', path: 'layout.liquid', oldText: 'site-shell', newText: '$&-x $1' },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.workspace.files['layout.liquid']).toContain('class="$&-x $1"');
    // The input is never modified.
    expect(design.files['layout.liquid']).toContain('class="site-shell"');
  });

  it('reports zero and several matches, overlapping ones included, as conflicts', () => {
    const files = { ...design.files, 'components/extra.liquid': 'aaa' };
    for (const [oldText, code] of [
      ['missing text', 'change.no-match'],
      ['aa', 'change.ambiguous-match'],
    ] as const) {
      const result = applyWorkspaceChanges({ files }, [
        { type: 'replace', path: 'components/extra.liquid', oldText, newText: 'b' },
      ]);
      expect(result).toMatchObject({ ok: false, conflict: true, diagnostics: [{ code }] });
    }
  });

  it('rejects bad paths and protects the manifest', () => {
    for (const change of [
      { type: 'write', path: '../escape.liquid', content: '' },
      { type: 'write', path: 'script.js', content: '' },
      { type: 'write', path: 'Templates/Home.liquid', content: '' },
      { type: 'delete', path: 'manifest.json' },
    ] satisfies WorkspaceChange[]) {
      const result = applyWorkspaceChanges(design, [change]);
      expect(result, change.path).toMatchObject({ ok: false, conflict: false });
    }
    expect(applyWorkspaceChanges(design, [])).toMatchObject({ ok: false });
  });

  it('applies changes in order', () => {
    const result = applyWorkspaceChanges(design, [
      { type: 'write', path: 'components/note.liquid', content: '<p>one</p>' },
      { type: 'replace', path: 'components/note.liquid', oldText: 'one', newText: 'two' },
      { type: 'delete', path: 'components/footer.liquid' },
    ]);
    expect(result).toMatchObject({
      ok: true,
      changedPaths: ['components/footer.liquid', 'components/note.liquid'],
    });
    if (!result.ok) return;
    expect(result.workspace.files['components/note.liquid']).toBe('<p>two</p>');
    expect(result.workspace.files['components/footer.liquid']).toBeUndefined();
  });
});

describe('workspace transactions', () => {
  it('accepts markup and CSS changed together and advances the sequence', async () => {
    const result = await apply([
      {
        type: 'replace',
        path: 'layout.liquid',
        oldText: '<div class="site-shell">',
        newText: '<div class="site-shell site-shell--wide">',
      },
      {
        type: 'write',
        path: 'styles/theme.css',
        content: `${design.files['styles/theme.css'] ?? ''}\n.site-shell--wide { max-width: none; }\n`,
      },
    ]);
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.sequence).toBe(1);
    expect(result.state.hash).toBe(workspaceHash(result.state.workspace));
    expect(result.state.hash).not.toBe(start.hash);
    expect(result.changedPaths).toEqual(['layout.liquid', 'styles/theme.css']);
    expect(start.sequence).toBe(0);
  });

  it('rejects changes written against an older sequence', async () => {
    const result = await apply(
      [{ type: 'write', path: 'components/x.liquid', content: '' }],
      start,
      3,
    );
    expect(result).toMatchObject({
      ok: false,
      conflict: true,
      diagnostics: [{ code: 'workspace.sequence-conflict' }],
    });
    expect(result.state).toBe(start);
  });

  it('rejects a change that leaves the manifest pointing at a missing file', async () => {
    const result = await apply([{ type: 'delete', path: 'templates/tag.liquid' }]);
    expect(result).toMatchObject({ ok: false, conflict: false });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'manifest.missing-file' }),
    );
  });

  it('rejects broken templates and CSS with their file and line', async () => {
    const result = await apply([
      { type: 'write', path: 'templates/tags.liquid', content: '<h1>Tags</h1>\n{% for %}' },
      {
        type: 'write',
        path: 'styles/theme.css',
        content: 'body {}\n.x { background: url(https://evil.example/a.png); }',
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'template.syntax', path: 'templates/tags.liquid', line: 2 }),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'css.url-not-allowed', path: 'styles/theme.css', line: 2 }),
    );
  });

  it('renders every route kind, so structural rules hold everywhere', async () => {
    // Fine on its own, but the layout no longer has the outlet every page needs.
    const result = await apply([
      {
        type: 'replace',
        path: 'layout.liquid',
        oldText: '<vibe-outlet></vibe-outlet>',
        newText: '<p>gone</p>',
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'layout.outlet', route: '/' }),
    );
    // `site` is available, `site.missing` is not: this only fails when the 404 route renders.
    const notFound = await apply([
      {
        type: 'write',
        path: 'templates/404.liquid',
        content: '<h1>{{ site.missing }}</h1>',
      },
    ]);
    expect(notFound.ok).toBe(false);
    expect(notFound.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'template.render',
        path: 'templates/404.liquid',
        route: '/404.html',
      }),
    );
  });

  it('checks one route of each kind, the smallest tag for tag pages', () => {
    const routes = createRouteManifest(content).routes;
    const chosen = representativeRoutes(routes, content);
    expect(chosen.map((route) => route.kind)).toEqual([
      'home',
      'post',
      'archive',
      'tags',
      'tag',
      'search',
      'not-found',
    ]);
    const size = (slug: string) =>
      content.posts.filter((post) => post.tags.some((tag) => tag.slug === slug)).length;
    const tag = chosen.find((route) => route.kind === 'tag');
    expect(size(tag?.tagSlug ?? '')).toBe(Math.min(...content.tags.map((item) => size(item.slug))));
    // Without content: the first route of each kind.
    expect(representativeRoutes(routes).find((route) => route.kind === 'tag')).toBe(
      routes.find((route) => route.kind === 'tag'),
    );
  });

  it('refuses code blocks a change makes unreadable, and keeps the ones a design already has', async () => {
    const theme = design.files['styles/theme.css'] ?? '';
    const dark = `${theme}\n.vibe-code { background: #0f172a; }\n`;
    const made = await apply([{ type: 'write', path: 'styles/theme.css', content: dark }]);
    expect(made).toMatchObject({ ok: false, conflict: false });
    expect(made.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'css.code-block-contrast',
        severity: 'error',
        path: 'styles/theme.css',
      }),
    );

    const fixed = await apply([
      {
        type: 'write',
        path: 'styles/theme.css',
        content: dark.replace('#0f172a;', '#0f172a; color-scheme: dark;'),
      },
    ]);
    expect(fixed.ok).toBe(true);
    // The literal background is only a hint to use the tokens.
    expect(fixed.diagnostics.map((item) => item.code)).toEqual(['css.token-literal-color']);

    const saved = initialWorkspaceState({
      ...design,
      files: { ...design.files, 'styles/theme.css': dark },
    });
    const other = await apply(
      [{ type: 'write', path: 'components/footer.liquid', content: '<footer>ok</footer>' }],
      saved,
    );
    expect(other.ok).toBe(true);
    expect(other.diagnostics).toEqual([
      expect.objectContaining({ code: 'css.code-block-contrast', severity: 'warning' }),
      expect.objectContaining({ code: 'css.token-literal-color', severity: 'warning' }),
    ]);
  });

  it('refuses a change that breaks the Style panel tokens, and keeps designs that never had them', async () => {
    const theme = design.files['styles/theme.css'] ?? '';
    const removed = await apply([
      {
        type: 'write',
        path: 'styles/theme.css',
        content: theme.replace(/\n\s*--accent: [^;]+;/u, ''),
      },
    ]);
    expect(removed).toMatchObject({ ok: false, conflict: false });
    expect(removed.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'css.token-missing',
        severity: 'error',
        path: 'styles/theme.css',
      }),
    );

    const unused = await apply([
      {
        type: 'write',
        path: 'styles/theme.css',
        content: theme.replaceAll('var(--font-body)', 'Georgia, serif'),
      },
    ]);
    expect(unused.ok).toBe(false);
    expect(unused.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'css.token-unused', severity: 'error' }),
    );

    // Changing the values is what the panel and the agent are meant to do.
    const recolored = await apply([
      {
        type: 'write',
        path: 'styles/theme.css',
        content: theme.replace('--accent: #075985;', '--accent: #c2410c;'),
      },
    ]);
    expect(recolored).toMatchObject({ ok: true, diagnostics: [] });

    // A design saved without the tokens can still be edited; it only gets warnings.
    const plain = 'body { background: white; color: black; font-family: Georgia, serif; }\n';
    const saved = initialWorkspaceState({
      ...design,
      files: { ...design.files, 'styles/theme.css': plain },
    });
    const edited = await apply(
      [{ type: 'write', path: 'styles/theme.css', content: `${plain}h1 { margin: 0; }\n` }],
      saved,
    );
    expect(edited.ok).toBe(true);
    expect(edited.diagnostics.filter((item) => item.code === 'css.token-missing')).toHaveLength(4);
    expect(edited.diagnostics.every((item) => item.severity === 'warning')).toBe(true);
  });

  it('refuses an AI change that adds words the writer did not write (ADR-035)', async () => {
    const HOME = 'templates/home.liquid';
    const heading = '<h1>{{ site.title }}</h1>';
    const byAi = (changes: WorkspaceChange[], request: string, state = start) =>
      applyTransaction({
        state,
        input: { expectedSequence: state.sequence, changes },
        renderer,
        content,
        siteUrl: SITE,
        writerText: { request },
      });
    const replace = (newText: string): WorkspaceChange[] => [
      { type: 'replace', path: HOME, oldText: heading, newText },
    ];
    const refused = async (changes: WorkspaceChange[], text: string) => {
      const result = await byAi(changes, 'Make it calmer');
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'design.writer-text',
          path: expect.stringMatching(/\.(liquid|css)$/u) as unknown,
          message: expect.stringContaining(text) as unknown,
        }),
      );
      // The writer's own edit of the same kind is theirs to make.
      expect((await apply(changes)).ok).toBe(true);
    };
    await refused(replace('<h1>{{ site.title | upcase }}</h1>'), 'site.title | upcase');
    await refused(replace(`${heading}<p class="tagline">Notes on cooking</p>`), 'Notes on cooking');
    await refused(replace(`${heading}{{ "Featured" }}`), 'Featured');
    await refused(
      [{ type: 'write', path: 'styles/extra.css', content: '.intro::before { content: "New"; }' }],
      'New',
    );
    // Words the writer asked for are theirs; so are UI words from text.* and fields as written.
    expect(
      (
        await byAi(
          replace(`${heading}<p class="tagline">Notes on cooking</p>`),
          'Put "Notes on cooking" under the title',
        )
      ).ok,
    ).toBe(true);
    expect(
      (await byAi(replace(`<h1 class="big">{{ site.title | escape }}</h1>{{ text.posts }}`), ''))
        .ok,
    ).toBe(true);
    // Words already in the design may move.
    const own = await apply(replace(`${heading}<p class="tagline">My own tagline</p>`));
    if (!own.ok) throw new Error('setup');
    const moved = await byAi(
      [
        {
          type: 'replace',
          path: HOME,
          oldText: '<p class="tagline">My own tagline</p>',
          newText: '',
        },
        {
          type: 'replace',
          path: 'components/footer.liquid',
          oldText: '</footer>',
          newText: '<p>My own tagline</p></footer>',
        },
      ],
      '',
      own.state,
    );
    expect(moved.ok).toBe(true);
  });

  it('keeps the last good workspace after a failure', async () => {
    const failed = await apply([{ type: 'write', path: 'layout.liquid', content: '{% if %}' }]);
    expect(failed.ok).toBe(false);
    expect(failed.state).toBe(start);
    const next = await apply([
      { type: 'write', path: 'components/footer.liquid', content: '<footer>ok</footer>' },
    ]);
    expect(next).toMatchObject({ ok: true, state: { sequence: 1 } });
  });
});

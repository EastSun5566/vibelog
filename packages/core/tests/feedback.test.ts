import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createGenerationService,
  createMemoryGenerationStore,
  type GenerationEvent,
  type GenerationStore,
} from '../src/agent/generation.js';
import { formatPatch } from '../src/agent/patch.js';
import type { GenerationStrategy } from '../src/agent/prompt.js';
import { changeScope } from '../src/agent/scope.js';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { createMemoryDesignStore } from '../src/design/revisions.js';
import type { WorkspaceChange } from '../src/design/changes.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import { createPlaywrightInspector } from '../src/inspection/playwright.js';
import type { InspectionResult, Inspector } from '../src/inspection/types.js';
import { createPreviewSearchCache } from '../src/preview/search.js';
import {
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewService,
} from '../src/preview/session.js';
import { closeSearch } from '../src/publisher/search.js';
import { createRenderer, type Renderer } from '../src/renderer/renderer.js';
import {
  currentSequence,
  editorialRedesignSteps,
  lastToolResult,
  responsiveRepairSteps,
  scriptedAgentModel,
} from '../src/testing/agent.js';
import { SITE, fixtureSnapshot } from './helpers.js';

const executablePath = process.env.CHROMIUM_PATH;
const browser = existsSync(executablePath ?? chromium.executablePath());

const THEME = 'styles/theme.css';
const USER = 'writer';

let content: ContentSnapshot;
let design: DesignWorkspace;
let renderer: Renderer;
let scratch: string;
let real: Inspector;

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  renderer = createRenderer({ isolation: 'inline' });
  scratch = await mkdtemp(join(tmpdir(), 'vibelog-feedback-'));
  real = createPlaywrightInspector({ executablePath });
});

afterAll(async () => {
  await real.close();
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
});

function setup(
  steps: FauxResponseStep[],
  options: {
    inspector?: Inspector;
    strategy?: GenerationStrategy;
    budgets?: Parameters<typeof createGenerationService>[0]['budgets'];
    images?: boolean;
  } = {},
) {
  const designs = createMemoryDesignStore();
  const preview = createPreviewService({
    designs,
    drafts: createMemoryDraftPointer(),
    sessions: createMemoryPreviewSessionStore(),
    content: {
      current: () => Promise.resolve(content),
      get: () => Promise.resolve(content),
    },
    renderer,
    siteUrl: () => SITE,
    defaultDesign: () => Promise.resolve(design),
    studioOrigin: 'https://studio.example.com',
    search: createPreviewSearchCache({ directory: scratch }),
  });
  const store = createMemoryGenerationStore();
  const model = scriptedAgentModel(steps, { images: options.images });
  const generations = createGenerationService({
    preview,
    store,
    model: () => model,
    inspector: options.inspector,
    strategy: options.strategy,
    budgets: options.budgets,
  });
  const run = async (prompt: string) => {
    const { session } = await preview.open({ userId: USER, blogId: 'blog' });
    const started = await generations.start({ previewSessionId: session.id, userId: USER, prompt });
    const generation = await generations.finished(started.id);
    if (!generation) throw new Error('no generation');
    return { generation, sessionId: session.id };
  };
  return { preview, store, designs, model, generations, run };
}

const eventsOf = async (store: GenerationStore, id: string): Promise<GenerationEvent[]> =>
  (await store.events(id, 0, 1000)).events;

const apply =
  (changes: WorkspaceChange[], text = 'Changing the design.'): FauxResponseStep =>
  (context) =>
    fauxAssistantMessage(
      [
        fauxText(text),
        fauxToolCall('apply_changes', {
          expectedSequence: currentSequence(context),
          patch: formatPatch(changes),
        }),
      ],
      { stopReason: 'toolUse' },
    );

const layoutChange = apply([
  { type: 'replace', path: THEME, oldText: 'gap: 3rem;', newText: 'gap: 2rem;' },
]);
const paletteChange = apply([
  { type: 'replace', path: THEME, oldText: '--accent: #075985;', newText: '--accent: #9a3412;' },
]);

/** An inspector that reports what it is told, or waits for the abort signal. */
function stubInspector(
  report: (call: number) => Partial<InspectionResult> | 'hang' | 'throw',
): Inspector & { calls: { screenshots: number }[] } {
  const calls: { screenshots: number }[] = [];
  return {
    calls,
    inspect(source, input, { signal } = {}) {
      calls.push({ screenshots: input.screenshots ?? 0 });
      const answer = report(calls.length);
      if (answer === 'throw') return Promise.reject(new Error('browser crashed'));
      if (answer === 'hang')
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        });
      return Promise.resolve({
        previewRevision: source.hash,
        sequence: source.sequence,
        diagnostics: [],
        pages: [],
        screenshots: Array.from({ length: input.screenshots ?? 0 }, (_, index) => ({
          id: String(index),
          route: '/',
          viewport: { width: 390, height: 844 },
          mimeType: 'image/jpeg' as const,
          data: 'aGVsbG8=',
          bytes: 5,
        })),
        blockedRequests: [],
        durationMs: 1,
        ...answer,
      });
    },
    close: () => Promise.resolve(),
  };
}

const overflow = {
  diagnostics: [
    {
      severity: 'error' as const,
      code: 'inspect.horizontal-overflow',
      message: 'The page is 1200px wide in a 390px viewport (390px)',
      route: '/',
    },
  ],
};

describe('change scope', () => {
  it('tells paint-only changes from layout changes and redesigns', async () => {
    const base = await loadBundledDesign();
    const css = base.files[THEME] ?? '';
    const withTheme = (text: string, extra: Record<string, string> = {}): DesignWorkspace => ({
      ...base,
      files: { ...base.files, [THEME]: text, ...extra },
    });
    expect(changeScope(base, base)).toBe('none');
    expect(
      changeScope(base, withTheme(css.replace('--accent: #075985;', '--accent: #9a3412;'))),
    ).toBe('style');
    expect(
      changeScope(base, withTheme(`${css}\na:hover { color: red; text-decoration: none; }`)),
    ).toBe('style');
    expect(changeScope(base, withTheme(`${css}\n.post-list { width: 1100px; }`))).toBe('layout');
    expect(changeScope(base, withTheme(`${css}\n:root { --content-width: 90rem; }`))).toBe(
      'layout',
    );
    expect(changeScope(base, withTheme(`${css}\n.prose { opacity: 0; }`))).toBe('layout');
    expect(
      changeScope(base, {
        ...base,
        files: { ...base.files, 'templates/home.liquid': '<h1>{{ site.title }}</h1>' },
      }),
    ).toBe('layout');
    expect(
      changeScope(base, {
        ...base,
        files: { ...base.files, 'layout.liquid': `${base.files['layout.liquid'] ?? ''}\n` },
      }),
    ).toBe('redesign');
    const big = Array.from({ length: 80 }, (_, index) => `.x${String(index)} { color: red; }`);
    expect(changeScope(base, withTheme(`${css}\n${big.join('\n')}`))).toBe('redesign');
  });
});

describe('inspection strategy', () => {
  it('finalizes a palette change without inspecting it', async () => {
    const inspector = stubInspector(() => ({}));
    const { run } = setup([paletteChange, fauxAssistantMessage('Done.')], { inspector });
    const { generation } = await run('A warmer accent');
    expect(generation.status).toBe('completed');
    expect(generation.strategy).toBe('tools-and-inspection');
    expect(inspector.calls).toHaveLength(0);
    expect(generation.metrics).toMatchObject({ inspections: 0, lastInspectionErrors: null });
  });

  it('inspects a layout change when the agent finishes, and sends errors back once', async () => {
    const inspector = stubInspector((call) => (call === 1 ? overflow : {}));
    const { run, store, model } = setup(
      [
        layoutChange,
        fauxAssistantMessage('Done.'),
        (context) => {
          const last = context.messages.at(-1);
          const text =
            last?.role === 'user' && Array.isArray(last.content)
              ? last.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
              : '';
          expect(text).toContain('inspect.horizontal-overflow');
          expect(text).toContain('"at":"390px"');
          return fauxAssistantMessage('Those widths are intended.');
        },
      ],
      { inspector },
    );
    const { generation } = await run('Narrower gap');
    expect(generation.status).toBe('completed');
    // No change after the report: nothing new to inspect.
    expect(inspector.calls).toHaveLength(1);
    expect(model.faux.state.callCount).toBe(3);
    expect(generation.metrics).toMatchObject({ inspections: 1, lastInspectionErrors: 1 });
    const events = await eventsOf(store, generation.id);
    expect(events.find((event) => event.type === 'inspection.completed')).toMatchObject({
      automatic: true,
      errors: 1,
    });
    expect(
      events.filter((event) => event.type === 'tool.started').map((event) => event.title),
    ).toContain('Checking the pages in a browser');
  });

  it('stops inspecting at the budget and finalizes', async () => {
    const inspector = stubInspector(() => overflow);
    const { run } = setup(
      [layoutChange, fauxAssistantMessage('Done.'), layoutChange, fauxAssistantMessage('Done.')],
      { inspector, budgets: { maxInspections: 1 } },
    );
    // The second change replaces text that the first one already changed: refused, then done.
    const { generation } = await run('Narrower gap');
    expect(generation.status).toBe('completed');
    expect(inspector.calls).toHaveLength(1);
    expect(generation.metrics.validationFailures).toBe(1);
  });

  it('sends screenshots of a redesign only to a model that takes images', async () => {
    const redesign = apply([
      { type: 'write', path: 'templates/home.liquid', content: '<h1>{{ site.title }}</h1>' },
      {
        type: 'write',
        path: 'templates/archive.liquid',
        content: '<h1>{{ text.posts }}</h1><vibe-pagination></vibe-pagination>',
      },
    ]);
    for (const images of [true, false]) {
      const inspector = stubInspector((call) => (call === 1 ? overflow : {}));
      const { run, model } = setup(
        [
          redesign,
          fauxAssistantMessage('Done.'),
          (context) => {
            const last = context.messages.at(-1);
            const pictures =
              last?.role === 'user' && Array.isArray(last.content)
                ? last.content.filter((block) => block.type === 'image').length
                : -1;
            expect(pictures).toBe(images ? 2 : 0);
            return fauxAssistantMessage('Fine as it is.');
          },
        ],
        { inspector, images },
      );
      const { generation } = await run('A minimal redesign');
      expect(generation.status).toBe('completed');
      expect(inspector.calls[0]?.screenshots).toBe(images ? 2 : 0);
      expect(generation.metrics.screenshots).toBe(images ? 2 : 0);
      expect(model.faux.state.callCount).toBe(3);
    }
  });

  it('completes when the browser fails, and cancels a running inspection', async () => {
    const broken = setup([layoutChange, fauxAssistantMessage('Done.')], {
      inspector: stubInspector(() => 'throw'),
    });
    const done = await broken.run('Narrower gap');
    expect(done.generation.status).toBe('completed');

    const slow = setup([layoutChange, fauxAssistantMessage('Done.')], {
      inspector: stubInspector(() => 'hang'),
    });
    const { session } = await slow.preview.open({ userId: USER, blogId: 'blog' });
    const started = await slow.generations.start({
      previewSessionId: session.id,
      userId: USER,
      prompt: 'Narrower gap',
    });
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const events = await eventsOf(slow.store, started.id);
      if (events.some((event) => event.type === 'tool.started' && event.name === 'inspect_preview'))
        break;
      await new Promise((resume) => setTimeout(resume, 10));
    }
    const cancelled = await slow.generations.cancel(started.id, USER);
    expect(cancelled).toMatchObject({ status: 'cancelled', recoverable: true });
  });

  it('runs the explicit tool, with its budget', async () => {
    const inspector = stubInspector(() => overflow);
    const inspectCall: FauxResponseStep = () =>
      fauxAssistantMessage(fauxToolCall('inspect_preview', { routes: ['/'] }), {
        stopReason: 'toolUse',
      });
    const { run, store } = setup(
      [
        inspectCall,
        (context) => {
          expect(lastToolResult(context)).toMatchObject({ ok: false, errors: 1 });
          return fauxAssistantMessage(fauxToolCall('inspect_preview', {}), {
            stopReason: 'toolUse',
          });
        },
        (context) => {
          expect(JSON.stringify(lastToolResult(context))).toContain('budget (1) is used up');
          return fauxAssistantMessage('Done.');
        },
      ],
      { inspector, budgets: { maxInspections: 1 } },
    );
    const { generation } = await run('Check the layout');
    expect(generation.status).toBe('completed');
    const events = await eventsOf(store, generation.id);
    expect(events.find((event) => event.type === 'inspection.completed')).toMatchObject({
      automatic: false,
    });
  });
});

describe('single-shot strategy', () => {
  it('makes one model call and keeps a valid change', async () => {
    const { run } = setup([paletteChange], { strategy: 'single-shot' });
    const { generation } = await run('A warmer accent');
    expect(generation).toMatchObject({
      status: 'completed',
      strategy: 'single-shot',
      usage: { modelCalls: 1, toolCalls: 1 },
    });
  });

  it('fails when its one change does not validate, without a repair turn', async () => {
    const { run, model } = setup(
      [
        apply([{ type: 'write', path: THEME, content: 'body { background: url(x.png) }' }]),
        fauxAssistantMessage('never asked'),
      ],
      { strategy: 'single-shot' },
    );
    const { generation } = await run('Anything');
    expect(generation).toMatchObject({
      status: 'failed',
      recoverable: false,
      error: { code: 'invalid-design' },
    });
    expect(model.faux.state.callCount).toBe(1);
  });
});

// The exit criterion of Phase 6, with real rendered output.
describe.skipIf(!browser)('browser feedback', () => {
  it('detects and repairs a responsive layout problem it introduced', async () => {
    const { run, store, preview, designs } = setup(responsiveRepairSteps(), { inspector: real });
    const { generation, sessionId } = await run('Show the posts in two columns');
    expect(generation.status).toBe('completed');
    expect(generation.metrics).toMatchObject({ inspections: 2, lastInspectionErrors: 0 });

    const events = await eventsOf(store, generation.id);
    const inspections = events.filter((event) => event.type === 'inspection.completed');
    expect(inspections).toMatchObject([
      { automatic: true, workspaceSequence: 1 },
      { automatic: true, workspaceSequence: 2, errors: 0 },
    ]);
    expect(
      inspections[0]?.type === 'inspection.completed' && inspections[0].errors,
    ).toBeGreaterThan(0);
    const reported = events.flatMap((event) =>
      event.type === 'diagnostics.updated' ? event.diagnostics : [],
    );
    expect(
      reported.some(
        (item) =>
          item.code === 'inspect.horizontal-overflow' &&
          `${item.message}\n${item.excerpt ?? ''}`.includes('section.post-list') &&
          item.message.endsWith('(390px)'),
      ),
    ).toBe(true);
    expect(events.filter((event) => event.type === 'preview.updated')).toHaveLength(2);

    const session = await preview.get(sessionId, USER);
    expect(session.files[THEME]).toContain('repeat(auto-fit, minmax(min(100%, 22rem), 1fr))');
    const revision = await designs.getRevision(generation.designRevisionId ?? '');
    expect(revision?.source).toBe('ai');
  }, 120_000);

  it('finds nothing to repair in a sound redesign', async () => {
    const { run, model } = setup(editorialRedesignSteps(), { inspector: real });
    const { generation } = await run('Redesign it as an editorial journal');
    expect(generation.status).toBe('completed');
    expect(generation.metrics).toMatchObject({ inspections: 1, lastInspectionErrors: 0 });
    expect(model.faux.state.callCount).toBe(4);
  }, 120_000);

  it('gives the agent real diagnostics and screenshots through the tool', async () => {
    const { run } = setup(
      [
        apply([
          {
            type: 'replace',
            path: THEME,
            oldText: '.post-list { display: grid; gap: 0; max-width: var(--content-width); }',
            newText: '.post-list { display: grid; width: 1100px; }',
          },
        ]),
        () =>
          fauxAssistantMessage(
            fauxToolCall('inspect_preview', {
              routes: ['/'],
              viewports: [{ width: 390, height: 844 }],
              screenshot: true,
            }),
            { stopReason: 'toolUse' },
          ),
        (context) => {
          const last = context.messages.at(-1);
          expect(last?.role).toBe('toolResult');
          const blocks = last?.role === 'toolResult' ? last.content : [];
          expect(blocks.filter((block) => block.type === 'image')).toHaveLength(1);
          const report = lastToolResult(context) as unknown as {
            ok: boolean;
            problems: { code: string; at?: string }[];
          };
          expect(report.ok).toBe(false);
          expect(report.problems[0]).toMatchObject({
            code: 'inspect.horizontal-overflow',
            at: '390px',
          });
          return fauxAssistantMessage('I will leave it for the writer.');
        },
      ],
      { inspector: real },
    );
    const { generation } = await run('A wide list');
    expect(generation.metrics).toMatchObject({ inspections: 1, screenshots: 1 });
  }, 120_000);
});

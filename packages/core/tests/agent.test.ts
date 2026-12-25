import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type AssistantMessage,
  type FauxResponseStep,
} from '@earendil-works/pi-ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { designLanguageGuide } from '../src/agent/docs.js';
import {
  createGenerationService,
  createMemoryGenerationStore,
  GenerationError,
  isTerminalEvent,
  type Generation,
  type GenerationEvent,
  type GenerationStore,
} from '../src/agent/generation.js';
import { contentProfile, routeContext } from '../src/agent/profile.js';
import {
  agentSystemPrompt,
  agentUserMessage,
  cleanScope,
  DEFAULT_AGENT_BUDGETS,
} from '../src/agent/prompt.js';
import { formatPatch } from '../src/agent/patch.js';
import { cleanSuggestions, runAgentTool, type AgentWorkspace } from '../src/agent/tools.js';
import type { ContentSnapshot } from '../src/content/index.js';
import { loadBundledDesign } from '../src/design/defaults.js';
import { createMemoryDesignStore } from '../src/design/revisions.js';
import type { DesignWorkspace } from '../src/design/workspace.js';
import {
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewService,
  PreviewError,
} from '../src/preview/session.js';
import { closeSearch } from '../src/publisher/search.js';
import { createRenderer, type Renderer } from '../src/renderer/renderer.js';
import {
  currentSequence,
  EDITORIAL_NEXT_STEPS,
  editorialRedesignSteps,
  MASTHEAD_KNOB,
  scriptedAgentModel,
} from '../src/testing/agent.js';
import {
  applyTransaction,
  checkDesign,
  initialWorkspaceState,
} from '../src/workspace/transaction.js';
import { SITE, fixtureSnapshot } from './helpers.js';

const STUDIO = 'https://studio.example.com';
const THEME = 'styles/theme.css';
const USER = 'writer';
const BLOG = 'blog';

let content: ContentSnapshot;
let design: DesignWorkspace;
let renderer: Renderer;
let scratch: string;

beforeAll(async () => {
  content = await fixtureSnapshot();
  design = await loadBundledDesign();
  renderer = createRenderer({ isolation: 'inline' });
  scratch = await mkdtemp(join(tmpdir(), 'vibelog-engine-agent-'));
});

afterAll(async () => {
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
});

function setup(
  steps: FauxResponseStep[],
  options: {
    budgets?: Parameters<typeof createGenerationService>[0]['budgets'];
    store?: GenerationStore;
    current?: () => ContentSnapshot;
    tokensPerSecond?: number;
  } = {},
) {
  const designs = createMemoryDesignStore();
  const drafts = createMemoryDraftPointer();
  const preview = createPreviewService({
    designs,
    drafts,
    sessions: createMemoryPreviewSessionStore(),
    content: {
      current: () => Promise.resolve(options.current?.() ?? content),
      get: (_blogId, id) => Promise.resolve(id === content.id ? content : null),
    },
    renderer,
    siteUrl: () => SITE,
    defaultDesign: () => Promise.resolve(design),
    studioOrigin: STUDIO,
  });
  const model = scriptedAgentModel(
    steps,
    options.tokensPerSecond ? { tokensPerSecond: options.tokensPerSecond } : {},
  );
  const store = options.store ?? createMemoryGenerationStore();
  const generations = createGenerationService({
    preview,
    store,
    model: () => model,
    budgets: options.budgets,
  });
  return { preview, generations, store, designs, drafts, model };
}

async function events(store: GenerationStore, id: string): Promise<GenerationEvent[]> {
  return (await store.events(id, 0, 1000)).events;
}

async function run(
  context: ReturnType<typeof setup>,
  prompt: string,
  options: { discard?: boolean } = {},
): Promise<{ generation: Generation; sessionId: string }> {
  const { session } = await context.preview.open({ userId: USER, blogId: BLOG });
  const started = await context.generations.start({
    previewSessionId: session.id,
    userId: USER,
    prompt,
    ...options,
  });
  const generation = await context.generations.finished(started.id);
  if (!generation) throw new Error('no generation');
  return { generation, sessionId: session.id };
}

/** A step that waits until the request is aborted, like a slow model. */
const hang: FauxResponseStep = (_context, options) =>
  new Promise((resolve) => {
    const signal = options?.signal;
    const done = () => {
      resolve(fauxAssistantMessage('', { stopReason: 'aborted' }));
    };
    if (signal?.aborted) done();
    else signal?.addEventListener('abort', done, { once: true });
  });

const accentStep: FauxResponseStep = (context) =>
  fauxAssistantMessage(
    [
      fauxText('Changing the accent color.'),
      fauxToolCall('apply_changes', {
        expectedSequence: currentSequence(context),
        patch: formatPatch([
          {
            type: 'replace',
            path: THEME,
            oldText: '--accent: #075985;',
            newText: '--accent: #b91c1c;',
          },
        ]),
      }),
    ],
    { stopReason: 'toolUse' },
  );

describe('agent documentation and read tools', () => {
  it('documents the design language from the validators’ own allowlists', () => {
    const guide = designLanguageGuide();
    for (const item of [
      'render',
      'truncate',
      'vibe-post-content',
      'vibe-outlet',
      'color-mix',
      '@media'.slice(1),
    ])
      expect(guide).toContain(item);
    expect(/- Tags: ([^.]+)\./u.exec(guide)?.[1]?.split(', ')).not.toContain('raw');
    expect(guide).not.toMatch(/[a-z][A-Z][a-z]+Context|applyChanges/u);
    expect(guide).toContain('No url()');
    expect(guide).toContain(
      'The only filters\n  allowed on them are default, escape, escape_once, lstrip, rstrip, size, strip, url_encode.',
    );
    const prompt = agentSystemPrompt(DEFAULT_AGENT_BUDGETS);
    expect(prompt).toContain("never the writer's words");
    expect(prompt).toContain('8 model turns and 24 tool calls');
  });

  it('sends the current design with the request', () => {
    const message = agentUserMessage({
      prompt: 'Make it warmer',
      state: initialWorkspaceState(design),
      currentRoute: '/blog/first-post/',
    });
    expect(message).toContain('Make it warmer');
    expect(message).toContain('--- styles/theme.css');
    expect(message).toContain('workspace is at sequence 0');
  });

  it('profiles the content and shows a route’s exact template variables', () => {
    const profile = contentProfile(content);
    expect(profile.posts).toBe(content.posts.length);
    expect(profile.features.code).toBeGreaterThan(0);
    expect(profile.features.math).toBeGreaterThan(0);
    expect(profile.sampleRoutes.post).toMatch(/^\/blog\//u);
    const home = routeContext(content, '/');
    expect(home?.kind).toBe('home');
    expect(Object.keys(home?.template ?? {})).toEqual(
      expect.arrayContaining(['site', 'author', 'nav', 'route', 'tags', 'text', 'posts', 'page']),
    );
    expect(routeContext(content, '/no/such/')).toBeNull();
  });

  it('runs every tool against a workspace', async () => {
    let state = initialWorkspaceState(design);
    const workspace: AgentWorkspace = {
      content,
      current: () => state,
      async apply(input) {
        const result = await applyTransaction({ state, input, renderer, content, siteUrl: SITE });
        if (result.ok) state = result.state;
        return result;
      },
      validate: () => checkDesign({ workspace: state.workspace, renderer, content, siteUrl: SITE }),
    };
    const list = JSON.parse((await runAgentTool(workspace, 'list_files', {})).text) as {
      files: { path: string }[];
    };
    expect(list.files.map((file) => file.path)).toContain(THEME);
    const read = await runAgentTool(workspace, 'read_file', { path: THEME });
    expect(read.activity).toBe(`Reading ${THEME}`);
    expect(read.text).toContain('--accent');
    expect((await runAgentTool(workspace, 'read_file', { path: 'nope.css' })).isError).toBe(true);
    expect((await runAgentTool(workspace, 'get_route_context', { route: '/nope/' })).isError).toBe(
      true,
    );
    expect((await runAgentTool(workspace, 'get_component_catalog', {})).text).toContain('vibe-toc');

    const bad = await runAgentTool(workspace, 'apply_changes', {
      expectedSequence: 0,
      patch: formatPatch([
        { type: 'write', path: THEME, content: 'body { background: url(x.png) }' },
      ]),
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('css.url-not-allowed');
    expect(state.sequence).toBe(0);

    const good = await runAgentTool(workspace, 'apply_changes', {
      expectedSequence: 0,
      patch: formatPatch([
        {
          type: 'replace',
          path: THEME,
          oldText: '--accent: #075985;',
          newText: '--accent: #b91c1c;',
        },
      ]),
    });
    expect(good.accepted?.sequence).toBe(1);
    expect(good.activity).toBe(`Updating ${THEME}`);
    expect(JSON.parse((await runAgentTool(workspace, 'validate', {})).text)).toMatchObject({
      ok: true,
    });
  });
  it('cleans next steps: one line each, no repeated labels, at most four', () => {
    expect(
      cleanSuggestions([
        { label: '  Bigger\n headings ', prompt: 'Make the\u200b headings\tbigger.' },
        { label: 'bigger HEADINGS', prompt: 'Again.' },
        { label: '', prompt: 'No label.' },
        { label: 'Serif', prompt: '' },
        { label: 'A', prompt: 'a' },
        { label: 'B', prompt: 'b' },
        { label: 'C', prompt: 'c' },
        { label: 'D', prompt: 'd' },
      ]),
    ).toEqual([
      { label: 'Bigger headings', prompt: 'Make the headings bigger.' },
      { label: 'A', prompt: 'a' },
      { label: 'B', prompt: 'b' },
      { label: 'C', prompt: 'c' },
    ]);
    expect(cleanSuggestions('not a list')).toEqual([]);
    expect(designLanguageGuide()).toContain('## Knobs');
    expect(agentSystemPrompt(DEFAULT_AGENT_BUDGETS)).toContain('suggest_next');
  });
});

describe('generation sessions', () => {
  it('applies a partial redesign and commits it as an AI revision', async () => {
    // Slow enough that the change streams for longer than one send interval.
    const context = setup([accentStep, fauxAssistantMessage('The accent is now red.')], {
      tokensPerSecond: 15,
    });
    const { generation, sessionId } = await run(context, 'Make the links red');
    expect(generation.status).toBe('completed');
    expect(generation.usage).toMatchObject({ modelCalls: 2, toolCalls: 1 });
    const revision = await context.designs.getRevision(generation.designRevisionId ?? '');
    expect(revision).toMatchObject({ source: 'ai', prompt: 'Make the links red' });
    expect(await context.drafts.get(BLOG)).toBe(revision?.id);
    const session = await context.preview.get(sessionId, USER);
    expect(session.unsaved).toBe(false);
    expect(session.generationId).toBeNull();
    expect(session.files[THEME]).toContain('--accent: #b91c1c;');

    const log = await events(context.store, generation.id);
    expect(log.map((event) => event.seq)).toEqual(log.map((_, index) => index + 1));
    expect(log[0]).toMatchObject({ type: 'session.started', sessionId: generation.id });
    expect(log.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'assistant.delta',
        'tool.started',
        'preview.updated',
        'tool.completed',
      ]),
    );
    expect(
      log.filter((event) => event.type.startsWith('session.') && event.type !== 'session.started'),
    ).toEqual([
      expect.objectContaining({
        type: 'session.completed',
        designRevisionId: revision?.id,
        changed: true,
      }),
    ]);
    expect(log.find((event) => event.type === 'tool.started')).toMatchObject({
      name: 'apply_changes',
      title: `Updating ${THEME}`,
    });
    // The change was shown while the model wrote it, before the call ran (ADR-022).
    const started = log.findIndex((event) => event.type === 'tool.started');
    const deltas = log.filter((event) => event.type === 'file.delta');
    expect(deltas.length).toBeGreaterThan(0);
    expect(log.findIndex((event) => event.type === 'file.delta')).toBeLessThan(started);
    const written: Record<string, string> = {};
    for (const piece of deltas.flatMap((delta) => delta.pieces))
      written[piece.field] = (written[piece.field] ?? '').slice(0, piece.offset) + piece.text;
    expect(deltas[0]?.pieces[0]).toMatchObject({ path: THEME, op: 'replace', change: 0 });
    expect(written).toEqual({ oldText: '--accent: #075985;', newText: '--accent: #b91c1c;' });
  });

  it('shows that the model is thinking before it writes', async () => {
    const thinkingStep: FauxResponseStep = (...args) => {
      const step = accentStep(...args) as AssistantMessage;
      const reasoning = fauxThinking('The writer wants red links. '.repeat(4));
      return { ...step, content: [reasoning, ...step.content] };
    };
    const context = setup([thinkingStep, fauxAssistantMessage('Done.')], { tokensPerSecond: 50 });
    const { generation } = await run(context, 'Make the links red');
    expect(generation.status).toBe('completed');
    const log = await events(context.store, generation.id);
    const thinking = log.filter((event) => event.type === 'assistant.thinking');
    expect(thinking.length).toBeGreaterThan(0);
    expect(thinking.at(-1)?.excerpt).toMatch(/^The writer/u);
    // Before anything the model writes.
    const firstThought = log.findIndex((event) => event.type === 'assistant.thinking');
    const firstWritten = log.findIndex(
      (event) => event.type === 'assistant.delta' || event.type === 'file.delta',
    );
    expect(firstThought).toBeLessThan(firstWritten);
  });

  it('applies a full redesign progressively, one valid preview after another', async () => {
    const context = setup(editorialRedesignSteps());
    const { generation, sessionId } = await run(context, 'Redesign it as an editorial journal');
    expect(generation.status).toBe('completed');
    const log = await events(context.store, generation.id);
    const updates = log.filter((event) => event.type === 'preview.updated');
    expect(updates).toHaveLength(2);
    // The palette is visible before the structural change starts.
    const order = log
      .filter(
        (event) =>
          event.type === 'preview.updated' ||
          (event.type === 'tool.started' && event.name === 'apply_changes'),
      )
      .map((event) => event.type);
    expect(order).toEqual(['tool.started', 'preview.updated', 'tool.started', 'preview.updated']);
    expect(updates.map((event) => event.type === 'preview.updated' && event.changedPaths)).toEqual([
      [THEME],
      expect.arrayContaining(['templates/home.liquid', THEME]),
    ]);
    const session = await context.preview.get(sessionId, USER);
    expect(session.files['templates/home.liquid']).toContain('masthead');
    expect(session.files[THEME]).toContain('--background: #f6f1e7;');
    const history = await context.preview.history(sessionId, USER);
    expect(history[0]).toMatchObject({
      source: 'ai',
      prompt: 'Redesign it as an editorial journal',
    });
  });

  it('ends a redesign with next steps and a knob, without another model call', async () => {
    const context = setup(editorialRedesignSteps());
    const { generation, sessionId } = await run(context, 'Redesign it as an editorial journal');
    expect(generation.status).toBe('completed');
    // Read, palette, structure, then the reply with suggest_next: four calls, none after it.
    expect(generation.usage.modelCalls).toBe(4);
    expect(context.model.faux.state.callCount).toBe(4);
    const log = await events(context.store, generation.id);
    const suggested = log.filter((event) => event.type === 'suggestions.updated');
    expect(suggested).toHaveLength(1);
    expect(suggested[0]).toMatchObject({ suggestions: EDITORIAL_NEXT_STEPS });
    // Before the ending, so a panel has the chips when the run completes.
    expect(log.findIndex((event) => event.type === 'suggestions.updated')).toBeLessThan(
      log.findIndex((event) => event.type === 'session.completed'),
    );
    const session = await context.preview.get(sessionId, USER);
    expect(JSON.parse(session.files['manifest.json'] ?? '{}')).toMatchObject({
      knobs: [MASTHEAD_KNOB],
    });
    expect(session.files[THEME]).toContain('--masthead-size: 3.6rem;');
  });

  it('keeps going when suggest_next comes with other tools, and the last list wins', async () => {
    const first = [
      { label: 'One', prompt: 'First idea.' },
      { label: 'Two', prompt: 'Second idea.' },
    ];
    const context = setup([
      fauxAssistantMessage(
        [fauxToolCall('suggest_next', { suggestions: first }), fauxToolCall('validate', {})],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [fauxText('Done.'), fauxToolCall('suggest_next', { suggestions: EDITORIAL_NEXT_STEPS })],
        { stopReason: 'toolUse' },
      ),
    ]);
    const { generation } = await run(context, 'Check it');
    expect(generation.status).toBe('completed');
    expect(generation.usage.modelCalls).toBe(2);
    const log = await events(context.store, generation.id);
    // `validate` is about the design as it is, whatever it finds.
    expect(log.find((event) => event.type === 'diagnostics.updated')).toMatchObject({
      refused: false,
    });
    const lists = log.flatMap((event) =>
      event.type === 'suggestions.updated' ? [event.suggestions] : [],
    );
    expect(lists).toEqual([first, EDITORIAL_NEXT_STEPS]);
  });

  it('asks again when the next steps repeat a label, and ends the run when they are fixed', async () => {
    const context = setup([
      fauxAssistantMessage(
        [
          fauxToolCall('suggest_next', {
            suggestions: [
              { label: 'Same', prompt: 'A.' },
              { label: ' same ', prompt: 'B.' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('suggest_next', { suggestions: EDITORIAL_NEXT_STEPS })], {
        stopReason: 'toolUse',
      }),
    ]);
    const { generation } = await run(context, 'Ideas');
    expect(generation.status).toBe('completed');
    expect(generation.usage.modelCalls).toBe(2);
    const log = await events(context.store, generation.id);
    expect(log.filter((event) => event.type === 'suggestions.updated')).toHaveLength(1);
    expect(
      log
        .filter((event) => event.type === 'tool.completed')
        .map((event) => event.type === 'tool.completed' && event.ok),
    ).toEqual([false, true]);
  });

  it('reports failed transactions to the agent, which repairs them', async () => {
    const context = setup([
      (ctx) =>
        fauxAssistantMessage(
          fauxToolCall('apply_changes', {
            expectedSequence: currentSequence(ctx),
            patch: formatPatch([
              {
                type: 'replace',
                path: THEME,
                oldText: '--accent: #075985;',
                newText: '--accent: #075985; background-image: url(x.png);',
              },
            ]),
          }),
          { stopReason: 'toolUse' },
        ),
      accentStep,
      fauxAssistantMessage('Fixed.'),
    ]);
    const { generation } = await run(context, 'Red links');
    expect(generation.status).toBe('completed');
    const log = await events(context.store, generation.id);
    const completed = log.filter((event) => event.type === 'tool.completed');
    expect(completed.map((event) => event.type === 'tool.completed' && event.ok)).toEqual([
      false,
      true,
    ]);
    const reported = log.find((event) => event.type === 'diagnostics.updated');
    expect(
      reported?.type === 'diagnostics.updated' &&
        reported.refused &&
        reported.diagnostics.some((diagnostic) => diagnostic.path === THEME),
    ).toBe(true);
    expect(log.filter((event) => event.type === 'preview.updated')).toHaveLength(1);
    // The model saw the diagnostics.
    const second = context.model.faux.state.callCount;
    expect(second).toBe(3);
  });

  it('refuses words the AI makes up, and keeps the design (ADR-035)', async () => {
    const context = setup([
      (ctx) =>
        fauxAssistantMessage(
          fauxToolCall('apply_changes', {
            expectedSequence: currentSequence(ctx),
            patch: formatPatch([
              {
                type: 'replace',
                path: 'templates/home.liquid',
                oldText: '<h1>{{ site.title }}</h1>',
                newText: '<h1>{{ site.title }}</h1><p>Thoughtful notes on code and life</p>',
              },
            ]),
          }),
          { stopReason: 'toolUse' },
        ),
      fauxAssistantMessage('The writer can add a tagline themselves.'),
    ]);
    const { generation } = await run(context, 'Add a tagline under the title');
    expect(generation.status).toBe('completed');
    const log = await events(context.store, generation.id);
    expect(log.filter((event) => event.type === 'tool.completed').map((event) => event.ok)).toEqual(
      [false],
    );
    const reported = log.find((event) => event.type === 'diagnostics.updated');
    expect(
      reported?.type === 'diagnostics.updated' &&
        reported.refused &&
        reported.diagnostics.some((diagnostic) => diagnostic.code === 'design.writer-text'),
    ).toBe(true);
    expect(log.filter((event) => event.type === 'preview.updated')).toHaveLength(0);
  });

  it('completes without a new revision when nothing changed', async () => {
    const context = setup([fauxAssistantMessage('The design already does that.')]);
    const { generation } = await run(context, 'Is it responsive?');
    expect(generation.status).toBe('completed');
    const log = await events(context.store, generation.id);
    expect(log.at(-1)).toMatchObject({ type: 'session.completed', changed: false });
    expect(generation.designRevisionId).toBe(generation.baseDesignRevisionId);
  });

  it('cancels a run, keeps its last valid design recoverable, and accepts it', async () => {
    const context = setup([accentStep, hang]);
    const { session } = await context.preview.open({ userId: USER, blogId: BLOG });
    const started = await context.generations.start({
      previewSessionId: session.id,
      userId: USER,
      prompt: 'Red',
    });
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (
        (await events(context.store, started.id)).some((event) => event.type === 'preview.updated')
      )
        break;
      await new Promise((done) => setTimeout(done, 10));
    }
    const cancelled = await context.generations.cancel(started.id, USER);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.recoverable).toBe(true);
    expect((await events(context.store, started.id)).at(-1)).toMatchObject({
      type: 'session.cancelled',
      recoverable: true,
    });
    // Nothing was committed; the preview keeps the change as unsaved edits.
    expect(await context.drafts.get(BLOG)).toBe(started.baseDesignRevisionId);
    const view = await context.preview.get(session.id, USER);
    expect(view).toMatchObject({ unsaved: true, generationId: null });
    // Cancelling again changes nothing.
    expect((await context.generations.cancel(started.id, USER)).status).toBe('cancelled');

    const accepted = await context.generations.accept(started.id, USER);
    const revision = await context.designs.getRevision(accepted.acceptedRevisionId ?? '');
    expect(revision).toMatchObject({ source: 'ai', prompt: 'Red' });
    expect(await context.drafts.get(BLOG)).toBe(revision?.id);
    await expect(context.generations.accept(started.id, USER)).rejects.toBeInstanceOf(
      GenerationError,
    );
  });

  it('stops at the budget and leaves the result for the writer to accept or discard', async () => {
    const reading = fauxAssistantMessage(fauxToolCall('list_files', {}), { stopReason: 'toolUse' });
    const context = setup([accentStep, reading, reading, reading], {
      budgets: { maxModelTurns: 2 },
    });
    const { generation, sessionId } = await run(context, 'Red');
    expect(generation).toMatchObject({
      status: 'failed',
      recoverable: true,
      error: { code: 'budget-exhausted' },
    });
    const discarded = await context.preview.discard(sessionId, USER);
    expect(discarded.unsaved).toBe(false);
    expect(discarded.files[THEME]).toContain('--accent: #075985;');
  });

  it('stops at the tool call budget', async () => {
    const many = fauxAssistantMessage(
      [
        fauxToolCall('list_files', {}),
        fauxToolCall('list_files', {}),
        fauxToolCall('list_files', {}),
      ],
      { stopReason: 'toolUse' },
    );
    const context = setup([many, many], { budgets: { maxToolCalls: 2 } });
    const { generation } = await run(context, 'Look around');
    expect(generation).toMatchObject({
      status: 'failed',
      recoverable: false,
      error: { code: 'budget-exhausted' },
    });
    expect(generation.usage.toolCalls).toBe(2);
  });

  it('fails cleanly when the provider fails', async () => {
    const context = setup([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'upstream exploded' }),
    ]);
    const { generation, sessionId } = await run(context, 'Anything');
    expect(generation).toMatchObject({
      status: 'failed',
      recoverable: false,
      error: { code: 'provider' },
    });
    expect((await context.preview.get(sessionId, USER)).generationId).toBeNull();
  });

  it('allows one generation per blog and holds the session against manual edits', async () => {
    const context = setup([hang]);
    const { session } = await context.preview.open({ userId: USER, blogId: BLOG });
    const started = await context.generations.start({
      previewSessionId: session.id,
      userId: USER,
      prompt: 'Slow',
    });
    const other = await context.preview.open({ userId: USER, blogId: BLOG });
    await expect(
      context.generations.start({
        previewSessionId: other.session.id,
        userId: USER,
        prompt: 'Again',
      }),
    ).rejects.toMatchObject({ code: 'busy' });
    await expect(
      context.preview.apply(session.id, USER, {
        expectedSequence: (await context.preview.get(session.id, USER)).sequence,
        changes: [{ type: 'write', path: THEME, content: 'body{}' }],
      }),
    ).rejects.toMatchObject({ code: 'generation-running' });
    await expect(context.generations.get(started.id, 'someone-else')).rejects.toMatchObject({
      code: 'not-found',
    });
    await context.generations.cancel(started.id, USER);
    // Released: manual edits work again.
    const view = await context.preview.get(session.id, USER);
    const { result } = await context.preview.apply(session.id, USER, {
      expectedSequence: view.sequence,
      changes: [
        {
          type: 'replace',
          path: THEME,
          oldText: '--accent: #075985;',
          newText: '--accent: #111111;',
        },
      ],
    });
    expect(result.ok).toBe(true);
  });

  it('refuses to start over unsaved edits unless they are discarded', async () => {
    const context = setup([accentStep, fauxAssistantMessage('Done.')]);
    const { session } = await context.preview.open({ userId: USER, blogId: BLOG });
    await context.preview.apply(session.id, USER, {
      expectedSequence: session.sequence,
      changes: [
        { type: 'replace', path: THEME, oldText: '--text: #1f2328;', newText: '--text: #000000;' },
      ],
    });
    const refused = await context.generations
      .start({ previewSessionId: session.id, userId: USER, prompt: 'Red' })
      .catch((cause: unknown) => cause);
    expect(refused).toBeInstanceOf(PreviewError);
    expect((refused as PreviewError).code).toBe('unsaved-changes');
    // No generation is left behind, so a new one can start.
    const started = await context.generations.start({
      previewSessionId: session.id,
      userId: USER,
      prompt: 'Red',
      discard: true,
    });
    const done = await context.generations.finished(started.id);
    expect(done?.status).toBe('completed');
    const files = (await context.preview.get(session.id, USER)).files[THEME] ?? '';
    expect(files).toContain('--text: #1f2328;');
    expect(files).toContain('--accent: #b91c1c;');
  });

  it('does not overwrite a draft that changed during the run', async () => {
    const late: { context?: ReturnType<typeof setup> } = {};
    const meddle: FauxResponseStep = async () => {
      // Another window commits a new draft while the agent works.
      const draft = await late.context?.drafts.get(BLOG);
      await late.context?.drafts.set(BLOG, 'someone-elses-revision', draft ?? null);
      return fauxAssistantMessage('Done.');
    };
    const context = setup([accentStep, meddle]);
    late.context = context;
    const { generation, sessionId } = await run(context, 'Red');
    expect(generation).toMatchObject({
      status: 'failed',
      recoverable: true,
      error: { code: 'draft-changed' },
    });
    expect(await context.drafts.get(BLOG)).toBe('someone-elses-revision');
    expect((await context.preview.get(sessionId, USER)).files[THEME]).toContain('#b91c1c');
  });

  it('does not commit when the content changed during the run', async () => {
    let changed = false;
    const other = { ...content, id: 'newer-content' };
    const context = setup(
      [
        accentStep,
        () => {
          changed = true;
          return fauxAssistantMessage('Done.');
        },
      ],
      { current: () => (changed ? other : content) },
    );
    const { generation } = await run(context, 'Red');
    expect(generation).toMatchObject({
      status: 'failed',
      recoverable: true,
      error: { code: 'content-changed' },
    });
  });

  it('recovers runs interrupted by a restart', async () => {
    const store = createMemoryGenerationStore();
    const first = setup([accentStep, hang], { store });
    const { session } = await first.preview.open({ userId: USER, blogId: BLOG });
    const started = await first.generations.start({
      previewSessionId: session.id,
      userId: USER,
      prompt: 'Red',
    });
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await events(store, started.id)).some((event) => event.type === 'preview.updated'))
        break;
      await new Promise((done) => setTimeout(done, 10));
    }
    // A second process sharing the stores starts and finds the run without an owner.
    const second = createGenerationService({
      preview: first.preview,
      store,
      model: () => first.model,
    });
    expect(await second.recoverInterrupted()).toBe(1);
    const recovered = await store.get(started.id);
    expect(recovered).toMatchObject({
      status: 'failed',
      recoverable: true,
      error: { code: 'interrupted' },
    });
    expect((await first.preview.get(session.id, USER)).generationId).toBeNull();
    // The first process's run then stops without a second terminal event.
    await first.generations.cancel(started.id, USER);
    const terminal = (await events(store, started.id)).filter(isTerminalEvent);
    expect(terminal).toHaveLength(1);
  });
});

describe('generations across processes', () => {
  /** A web process and a worker: separate services over the same stores. */
  function processes(steps: FauxResponseStep[]) {
    const stores = {
      designs: createMemoryDesignStore(),
      drafts: createMemoryDraftPointer(),
      sessions: createMemoryPreviewSessionStore(),
    };
    const previewIn = () =>
      createPreviewService({
        ...stores,
        content: {
          current: () => Promise.resolve(content),
          get: (_blogId, id) => Promise.resolve(id === content.id ? content : null),
        },
        renderer,
        siteUrl: () => SITE,
        defaultDesign: () => Promise.resolve(design),
        studioOrigin: STUDIO,
      });
    const model = scriptedAgentModel(steps);
    const store = createMemoryGenerationStore();
    const scheduled: string[] = [];
    const webPreview = previewIn();
    const web = createGenerationService({
      preview: webPreview,
      store,
      model: () => model,
      schedule: (generation) => {
        scheduled.push(generation.id);
        return Promise.resolve();
      },
    });
    const worker = createGenerationService({
      preview: previewIn(),
      store,
      model: () => model,
      cancelPollMs: 20,
    });
    return { web, worker, webPreview, previewIn, store, scheduled, model };
  }

  it('starts a generation in the web process and runs it in the worker', async () => {
    const { web, worker, webPreview, store, scheduled } = processes([
      accentStep,
      fauxAssistantMessage('A red accent.'),
    ]);
    const { session } = await webPreview.open({ userId: USER, blogId: BLOG });
    const started = await web.start({ previewSessionId: session.id, userId: USER, prompt: 'Red' });
    expect(started).toMatchObject({ status: 'running', executions: 0 });
    expect(scheduled).toEqual([started.id]);
    // The hold is taken before the worker starts: manual edits wait for the run.
    expect((await webPreview.get(session.id, USER)).generationId).toBe(started.id);

    const done = await worker.execute(started.id);
    expect(done).toMatchObject({ status: 'completed', executions: 1 });
    const theme = (await webPreview.get(session.id, USER)).files[THEME] ?? '';
    expect(theme).toContain('--accent: #b91c1c;');
    // A task delivered twice finds the run ended.
    expect(await worker.execute(started.id)).toMatchObject({ status: 'completed' });
    expect((await events(store, started.id)).filter(isTerminalEvent)).toHaveLength(1);
  });

  it('cancels a run in the worker from the web process', async () => {
    const { web, worker, webPreview, store } = processes([accentStep, hang]);
    const { session } = await webPreview.open({ userId: USER, blogId: BLOG });
    const started = await web.start({ previewSessionId: session.id, userId: USER, prompt: 'Red' });
    const running = worker.execute(started.id);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await events(store, started.id)).some((event) => event.type === 'preview.updated'))
        break;
      await new Promise((done) => setTimeout(done, 10));
    }
    await web.cancel(started.id, USER);
    expect(await running).toMatchObject({ status: 'cancelled', recoverable: true });
    expect((await webPreview.get(session.id, USER)).generationId).toBeNull();
  });

  it('marks a run whose worker died as interrupted when the task is retried', async () => {
    const { web, worker, webPreview, store } = processes([accentStep]);
    const { session } = await webPreview.open({ userId: USER, blogId: BLOG });
    const started = await web.start({ previewSessionId: session.id, userId: USER, prompt: 'Red' });
    // A worker took the task and died before it ended.
    await store.update({ ...started, executions: 1 });
    expect(await worker.execute(started.id)).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
    });
    expect((await webPreview.get(session.id, USER)).generationId).toBeNull();
  });

  it("stops a run that another worker ended, and lets that worker's outcome stand", async () => {
    const { web, worker, webPreview, previewIn, store, model } = processes([accentStep, hang]);
    const { session } = await webPreview.open({ userId: USER, blogId: BLOG });
    const started = await web.start({ previewSessionId: session.id, userId: USER, prompt: 'Red' });
    // The first worker is slow, not dead: its lease runs out and a second worker takes the task.
    const slow = worker.execute(started.id);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await events(store, started.id)).some((event) => event.type === 'preview.updated'))
        break;
      await new Promise((done) => setTimeout(done, 10));
    }
    const second = createGenerationService({
      preview: previewIn(),
      store,
      model: () => model,
      cancelPollMs: 20,
    });
    const interrupted = await second.execute(started.id);
    expect(interrupted).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
    const logged = (await events(store, started.id)).length;
    // The first worker stops without waiting for its model, and writes nothing more.
    expect(await slow).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
    const after = await events(store, started.id);
    expect(after).toHaveLength(logged);
    expect(after.at(-1)).toMatchObject({ type: 'session.failed', code: 'interrupted' });
    expect(await store.get(started.id)).toMatchObject({ finishedAt: interrupted.finishedAt });
    expect((await webPreview.get(session.id, USER)).generationId).toBeNull();
  });

  it('retries a session change that another process stored first', async () => {
    const { webPreview, previewIn } = processes([]);
    const otherPreview = previewIn();
    const { session } = await webPreview.open({ userId: USER, blogId: BLOG });
    // Two processes change the same session at once: each write is checked against the stored
    // version, and the one that lost runs again on the session as it is now.
    const [navigated, applied] = await Promise.all([
      webPreview.navigate(session.id, USER, '/blog/'),
      otherPreview.apply(session.id, USER, {
        expectedSequence: session.sequence,
        changes: [{ type: 'replace', path: THEME, oldText: 'gap: 3rem;', newText: 'gap: 2rem;' }],
      }),
    ]);
    expect(navigated.currentRoute).toBe('/blog/');
    expect(applied.result.ok).toBe(true);
    const final = await webPreview.get(session.id, USER);
    expect(final).toMatchObject({ currentRoute: '/blog/', sequence: session.sequence + 1 });
    expect(final.files[THEME]).toContain('gap: 2rem;');
  });
});

describe('generation event store', () => {
  it('numbers events, waits for new ones and reports dropped ones', async () => {
    const store = createMemoryGenerationStore({ maxEvents: 3 });
    const generation = {
      id: 'g',
      blogId: 'b',
      status: 'running',
    } as Generation;
    expect(await store.create(generation)).toBe(true);
    expect(await store.create({ ...generation, id: 'h' })).toBe(false);
    const waiting = store.wait('g', 0, { timeoutMs: 5_000 });
    await store.append('g', { type: 'session.started', sessionId: 'g' });
    await waiting;
    for (let index = 0; index < 4; index += 1)
      await store.append('g', { type: 'assistant.delta', text: String(index) });
    const { events: kept, firstSeq } = await store.events('g', 0, 10);
    expect(kept.map((event) => event.seq)).toEqual([3, 4, 5]);
    expect(firstSeq).toBe(3);
    const started = Date.now();
    await store.wait('g', 5, { timeoutMs: 30 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  it('keeps an ended generation ended against a stale running copy', async () => {
    const store = createMemoryGenerationStore();
    const generation = { id: 'g', blogId: 'b', status: 'running' } as Generation;
    await store.create(generation);
    await store.update({ ...generation, status: 'failed' });
    await store.update(generation);
    expect((await store.get('g'))?.status).toBe('failed');
  });
});

describe('readability in the request (ADR-040)', () => {
  it('lists the issues the design already has, at most 12', async () => {
    const state = initialWorkspaceState(await loadBundledDesign());
    expect(
      agentUserMessage({ prompt: 'Calmer', state, currentRoute: '/', readability: [] }),
    ).not.toContain('Readability problems');
    const issue = (index: number) => ({
      code: 'readability.font-size',
      message: `font-size 8px on .s${String(index)} is below 12px.`,
      path: 'styles/theme.css',
      value: '8px',
      target: '12px',
    });
    const message = agentUserMessage({
      prompt: 'Easier to read',
      state,
      currentRoute: '/',
      readability: Array.from({ length: 14 }, (_, index) => issue(index)),
    });
    expect(message).toContain(
      'Readability problems the design already has:\n- font-size 8px on .s0',
    );
    expect(message).toContain('- font-size 8px on .s11 is below 12px.\n- and 2 more');
    expect(message).not.toContain('.s12 ');
  });
});

describe('scoped requests (ADR-039)', () => {
  it('adds the selected element to the request only when there is one', async () => {
    const state = initialWorkspaceState(await loadBundledDesign());
    const plain = agentUserMessage({ prompt: 'Bigger', state, currentRoute: '/' });
    expect(plain).not.toContain('selected one element');
    const scope = cleanScope({
      route: '/blog/hello/',
      target: 'body > main > article > h1',
      label: 'Page title',
      text: 'Hello\u0007 world',
      selectors: ['.article-header h1', '.article-header h1', '', 42, 'h1'],
    });
    expect(scope).toEqual({
      route: '/blog/hello/',
      target: 'body > main > article > h1',
      label: 'Page title',
      text: 'Hello world',
      selectors: ['.article-header h1', 'h1'],
    });
    const scoped = agentUserMessage({ prompt: 'Bigger', state, currentRoute: '/', scope });
    expect(scoped).toContain(
      'on /blog/hello/: the Page title, `body > main > article > h1`, with the text "Hello world".',
    );
    expect(scoped).toContain('- `.article-header h1`\n- `h1`');
    expect(scoped.indexOf('selected one element')).toBeLessThan(scoped.indexOf('Current design:'));
  });

  it('drops a scope that names no element and keeps at most 24 selectors', () => {
    expect(cleanScope(null)).toBeNull();
    expect(cleanScope({ route: 'x', target: 'h1', label: 'Title' })).toBeNull();
    expect(cleanScope({ route: '/', target: '', label: 'Title' })).toBeNull();
    const many = cleanScope({
      route: '/',
      target: 'h1',
      label: 'Title',
      selectors: Array.from({ length: 40 }, (_, index) => `.s${String(index)}`),
    });
    expect(many?.selectors).toHaveLength(24);
  });

  it('stores the scope with the generation and sends it to the agent', async () => {
    let request = '';
    const context = setup([
      (transcript) => {
        const first = transcript.messages.find((message) => message.role === 'user');
        request = typeof first?.content === 'string' ? first.content : '';
        return fauxAssistantMessage('Nothing to change.');
      },
    ]);
    const { session } = await context.preview.open({ userId: USER, blogId: BLOG });
    const started = await context.generations.start({
      previewSessionId: session.id,
      userId: USER,
      prompt: 'Make it bigger',
      scope: { route: '/', target: 'body > h1', label: 'Page title', text: '', selectors: ['h1'] },
    });
    const generation = await context.generations.finished(started.id);
    expect(generation?.scope).toMatchObject({ target: 'body > h1', selectors: ['h1'] });
    expect(request).toContain('the Page title, `body > h1`.');
  });
});

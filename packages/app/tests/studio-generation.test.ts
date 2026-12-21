import { join } from 'node:path';
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai';
import {
  createContentSnapshot,
  createGenerationService,
  createMemoryDesignStore,
  createMemoryDraftPointer,
  createMemoryGenerationStore,
  createMemoryPreviewSessionStore,
  createPreviewService,
  createRenderer,
  loadBundledDesign,
  readSourceArtifact,
  type ContentSnapshot,
  type DesignRevision,
  type Generation,
  type GenerationEvent,
  type PreviewSessionView,
} from '@vibelog/core';
import {
  currentSequence,
  EDITORIAL_NEXT_STEPS,
  editorialRedesignSteps,
  formatPatch,
  scriptedAgentModel,
} from '@vibelog/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStudioApp, type StudioUser } from '../src/studio/index.js';

const STUDIO = 'https://studio.example.com';
const PREVIEW = 'https://preview.example.net';
const THEME = 'styles/theme.css';
const renderer = createRenderer({ isolation: 'inline' });
afterAll(() => renderer.close());

let content: ContentSnapshot;
beforeAll(async () => {
  const raw = await readSourceArtifact(
    join(import.meta.dirname, '..', '..', 'core', 'fixtures', 'source'),
  );
  content = await createContentSnapshot(raw, { createdAt: '2026-01-01T00:00:00.000Z' });
}, 60_000);

/** Waits until the request is aborted, like a slow model. */
const hang: FauxResponseStep = (_context, options) =>
  new Promise((resolve) => {
    const done = () => {
      resolve(fauxAssistantMessage('', { stopReason: 'aborted' }));
    };
    if (options?.signal?.aborted) done();
    else options?.signal?.addEventListener('abort', done, { once: true });
  });

const accent: FauxResponseStep = (context) =>
  fauxAssistantMessage(
    [
      fauxText('Red links.'),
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

function setup(steps: () => FauxResponseStep[], options: { maxEvents?: number } = {}) {
  let user: StudioUser | null = { userId: 'writer', blogIds: ['blog'] };
  const service = createPreviewService({
    designs: createMemoryDesignStore(),
    drafts: createMemoryDraftPointer(),
    sessions: createMemoryPreviewSessionStore(),
    content: {
      current: () => Promise.resolve(content),
      get: () => Promise.resolve(content),
    },
    renderer,
    siteUrl: () => 'https://writer.example.com',
    defaultDesign: () => loadBundledDesign(),
    studioOrigin: STUDIO,
  });
  const store = createMemoryGenerationStore({ maxEvents: options.maxEvents });
  const generations = createGenerationService({
    preview: service,
    store,
    model: () => scriptedAgentModel(steps()),
  });
  const studio = createStudioApp({
    service,
    studioOrigin: STUDIO,
    previewOrigin: PREVIEW,
    authenticate: () => Promise.resolve(user),
    clientDir: join(import.meta.dirname, 'missing-client'),
    generations: { service: generations, store },
    keepAliveMs: 20,
  });
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    studio.request(`${STUDIO}${path}`, {
      method,
      headers: {
        Origin: STUDIO,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const open = async () => {
    const response = await call('POST', '/api/sessions', { blogId: 'blog' });
    return ((await response.json()) as { session: PreviewSessionView }).session;
  };
  const start = async (sessionId: string, prompt = 'Make the links red', discard?: boolean) => {
    const response = await call('POST', `/api/sessions/${sessionId}/generations`, {
      prompt,
      discard,
    });
    expect(response.status).toBe(202);
    return ((await response.json()) as { generation: Generation }).generation;
  };
  return {
    call,
    open,
    start,
    generations,
    signIn: (next: StudioUser | null) => {
      user = next;
    },
  };
}

interface Sse {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

function parseSse(text: string): Sse[] {
  return text
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const message: Sse = {};
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) message.comment = line.slice(1).trim();
        const match = /^(id|event|data): ?(.*)$/u.exec(line);
        if (match?.[1] === 'id' || match?.[1] === 'event' || match?.[1] === 'data')
          message[match[1]] = match[2];
      }
      return message;
    });
}

const eventsOf = (messages: Sse[]) =>
  messages
    .filter((message) => message.data && !message.event)
    .map((message) => JSON.parse(message.data ?? '') as GenerationEvent);

/** Reads a stream until `until` holds for what has arrived, then stops reading. */
async function readUntil(response: Response, until: (text: string) => boolean) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('no body');
  const decoder = new TextDecoder();
  let text = '';
  while (!until(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

describe('generation API', () => {
  it('offers the AI panel only when generations are configured', async () => {
    const { call } = setup(() => []);
    expect(await (await call('GET', '/')).text()).toContain('data-ai="true"');
  });

  it('runs a generation and streams its events in order to the end', async () => {
    const { call, open, start } = setup(editorialRedesignSteps);
    const session = await open();
    const generation = await start(session.id, 'An editorial journal');
    expect(generation).toMatchObject({ status: 'running', prompt: 'An editorial journal' });

    const response = await call('GET', `/api/generations/${generation.id}/events`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/event-stream');
    // The stream ends by itself after the terminal event.
    const messages = parseSse(await response.text());
    const events = eventsOf(messages);
    expect(messages.filter((message) => message.data).map((message) => message.id)).toEqual(
      events.map((event) => String(event.seq)),
    );
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events.filter((event) => event.type === 'preview.updated')).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: 'session.completed', changed: true });
    // The agent's next steps reach the panel before the ending (ADR-038).
    expect(events.find((event) => event.type === 'suggestions.updated')).toMatchObject({
      suggestions: EDITORIAL_NEXT_STEPS,
    });

    const done = (await (await call('GET', `/api/generations/${generation.id}`)).json()) as {
      generation: Generation;
    };
    expect(done.generation.status).toBe('completed');
    const { revisions } = (await (
      await call('GET', `/api/sessions/${session.id}/history`)
    ).json()) as { revisions: DesignRevision[] };
    expect(revisions[0]).toMatchObject({ source: 'ai', prompt: 'An editorial journal' });
  });

  it('resumes after Last-Event-ID or ?after=', async () => {
    const { call, open, start, generations } = setup(() => [accent, fauxAssistantMessage('Done.')]);
    const generation = await start((await open()).id);
    await generations.finished(generation.id);
    const all = eventsOf(
      parseSse(await (await call('GET', `/api/generations/${generation.id}/events`)).text()),
    );
    const resumed = eventsOf(
      parseSse(
        await (
          await call('GET', `/api/generations/${generation.id}/events`, undefined, {
            'Last-Event-ID': '3',
          })
        ).text(),
      ),
    );
    expect(resumed).toEqual(all.slice(3));
    const after = eventsOf(
      parseSse(
        await (await call('GET', `/api/generations/${generation.id}/events?after=2`)).text(),
      ),
    );
    expect(after).toEqual(all.slice(2));
  });

  it('sends a reset with the generation when older events are gone', async () => {
    const { call, open, start, generations } = setup(editorialRedesignSteps, { maxEvents: 3 });
    const generation = await start((await open()).id);
    await generations.finished(generation.id);
    const messages = parseSse(
      await (await call('GET', `/api/generations/${generation.id}/events`)).text(),
    );
    expect(messages[0]?.event).toBe('reset');
    expect(JSON.parse(messages[0]?.data ?? '{}')).toMatchObject({
      generation: { id: generation.id, status: 'completed' },
    });
    const events = eventsOf(messages);
    expect(events).toHaveLength(3);
    expect(events.at(-1)?.type).toBe('session.completed');
  });

  it('streams live, keeps the connection alive, and ends when the run is cancelled', async () => {
    const { call, open, start } = setup(() => [accent, hang]);
    const session = await open();
    const generation = await start(session.id);
    const stream = await call('GET', `/api/generations/${generation.id}/events`);
    const live = await readUntil(
      stream,
      (text) => text.includes('preview.updated') && text.includes(': keep-alive'),
    );
    expect(eventsOf(parseSse(live)).map((event) => event.type)).toContain('session.started');

    // While it runs, the session is held against manual changes.
    const view = (await (await call('GET', `/api/sessions/${session.id}`)).json()) as {
      session: PreviewSessionView;
    };
    const manual = await call('POST', `/api/sessions/${session.id}/changes`, {
      expectedSequence: view.session.sequence,
      changes: [{ type: 'write', path: THEME, content: 'body{}' }],
    });
    expect(manual.status).toBe(409);
    expect(await manual.json()).toMatchObject({ code: 'generation-running' });
    const busy = await call('POST', `/api/sessions/${session.id}/generations`, { prompt: 'Again' });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: 'busy' });

    const rest = call('GET', `/api/generations/${generation.id}/events`, undefined, {
      'Last-Event-ID': '1',
    });
    const cancelled = await call('POST', `/api/generations/${generation.id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({
      generation: { status: 'cancelled', recoverable: true },
    });
    const tail = eventsOf(parseSse(await (await rest).text()));
    expect(tail[0]?.seq).toBe(2);
    expect(tail.at(-1)).toMatchObject({ type: 'session.cancelled', recoverable: true });

    // The writer keeps the result; a second accept is refused.
    const accepted = await call('POST', `/api/generations/${generation.id}/accept`, {});
    expect(accepted.status).toBe(200);
    const { generation: kept } = (await accepted.json()) as { generation: Generation };
    expect(kept.acceptedRevisionId).toEqual(expect.any(String));
    const again = await call('POST', `/api/generations/${generation.id}/accept`, {});
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'not-recoverable' });
  });

  it('discards a stopped run’s result and refuses to start over unsaved edits', async () => {
    const { call, open, start } = setup(() => [accent, hang]);
    const session = await open();
    const generation = await start(session.id);
    await readUntil(await call('GET', `/api/generations/${generation.id}/events`), (text) =>
      text.includes('preview.updated'),
    );
    await call('POST', `/api/generations/${generation.id}/cancel`, {});
    const refused = await call('POST', `/api/sessions/${session.id}/generations`, {
      prompt: 'Again',
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'unsaved-changes' });
    const discarded = await call('POST', `/api/sessions/${session.id}/discard`, {});
    expect(discarded.status).toBe(200);
    const { session: clean } = (await discarded.json()) as { session: PreviewSessionView };
    expect(clean.unsaved).toBe(false);
    expect(clean.files[THEME]).toContain('--accent: #075985;');
  });

  it('shows a generation only to its owner and validates requests', async () => {
    const { call, open, start, signIn, generations } = setup(() => [
      fauxAssistantMessage('Nothing to do.'),
    ]);
    const generation = await start((await open()).id);
    await generations.finished(generation.id);
    expect((await call('GET', '/api/generations/nope')).status).toBe(404);
    expect((await call('POST', `/api/sessions/x/generations`, { prompt: '   ' })).status).toBe(400);
    signIn({ userId: 'someone-else', blogIds: ['blog'] });
    for (const path of ['', '/events'])
      expect((await call('GET', `/api/generations/${generation.id}${path}`)).status).toBe(404);
    expect((await call('POST', `/api/generations/${generation.id}/cancel`, {})).status).toBe(404);
  });
});

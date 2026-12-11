// Compares the two forms of `apply_changes` with a real model (ADR-031 prototype): the JSON
// `changes` array and the `patch` text. Each prompt runs once in each form, interleaved, with the
// production strategy (`tools`, no inspection). It measures when the writer first sees a change
// (the first `file.delta` event), when the first `apply_changes` call starts and the first
// preview, the total time, rejected calls and patches the platform could not read. Each result
// is then checked by the same independent browser inspection as the strategy benchmark, and a
// 1440 px screenshot of the home page is saved for a side-by-side look.
//
// Events go to a memory store here: production appends them to Postgres one at a time (about
// 0.3 s each with Neon), which this does not include.
//
// Usage: VIBELOG_AI_PROVIDER=<provider> VIBELOG_AI_MODEL=<model> \
//          tsx scripts/patch-format-benchmark.ts --out <directory> [--only <prompt index>]
// The provider's key comes from its usual environment variable. It makes real, billed requests.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Context } from '@earendil-works/pi-ai';
import {
  closeSearch,
  createAgentModel,
  createContentSnapshot,
  createGenerationService,
  createMemoryDesignStore,
  createMemoryDraftPointer,
  createMemoryGenerationStore,
  createMemoryPreviewSessionStore,
  createPreviewSearchCache,
  createPreviewService,
  createRenderer,
  DEFAULT_VIEWPORTS,
  loadBundledDesign,
  readSourceArtifact,
  type AgentModel,
  type GenerationEventBody,
} from '../src/index.js';
import { createPlaywrightInspector } from '../src/inspection/index.js';

const { values } = parseArgs({
  options: { out: { type: 'string' }, only: { type: 'string' } },
});
const provider = process.env.VIBELOG_AI_PROVIDER;
const modelId = process.env.VIBELOG_AI_MODEL;
if (!provider || !modelId || !values.out) {
  console.error('Set VIBELOG_AI_PROVIDER, VIBELOG_AI_MODEL (and the provider key) and pass --out.');
  process.exit(2);
}
const OUT = values.out;

const PROMPTS = [
  'Make it a calm editorial design with serif headings and a warm paper background.',
  'Use a warm, earthy color palette.',
  'Show the posts on the home page as a two-column grid of cards.',
  'Make the header navigation horizontal on wide screens and keep it usable on phones.',
  'Redesign the blog as a minimal Swiss-style magazine with a bold masthead.',
];
const FORMATS = ['json', 'patch'] as const;

const content = await createContentSnapshot(
  await readSourceArtifact(join(import.meta.dirname, '..', 'fixtures', 'source')),
  { createdAt: new Date().toISOString() },
);
const scratch = await mkdtemp(join(tmpdir(), 'vibelog-patch-benchmark-'));
await mkdir(OUT, { recursive: true });
const renderer = createRenderer();
const inspector = createPlaywrightInspector({ executablePath: process.env.CHROMIUM_PATH });
const real = createAgentModel(provider, modelId);

interface Run {
  prompt: number;
  format: (typeof FORMATS)[number];
  status: string;
  error: string | null;
  firstDeltaMs: number | null;
  firstApplyMs: number | null;
  firstPreviewMs: number | null;
  durationMs: number | null;
  deltaEvents: number;
  applyCalls: number;
  validationFailures: number;
  /** `apply_changes` results that said the patch could not be read (also in `validationFailures`). */
  patchErrors: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  finalErrors: number;
  finalCodes: string[];
}
const runs: Run[] = [];

const only = values.only === undefined ? null : Number(values.only);
try {
  for (const [index, prompt] of PROMPTS.entries()) {
    if (only !== null && only !== index) continue;
    for (const format of FORMATS) {
      // The tool results the agent saw, from the context of its last model call.
      let lastContext: Context | null = null;
      const model: AgentModel = {
        ...real,
        call(context, options) {
          lastContext = context;
          return real.call(context, options);
        },
      };
      const store = createMemoryGenerationStore();
      const t0 = Date.now();
      const seen: { type: string; name?: string; at: number }[] = [];
      const append = store.append.bind(store);
      store.append = (id: string, body: GenerationEventBody) => {
        seen.push({
          type: body.type,
          ...(body.type === 'tool.started' ? { name: body.name } : {}),
          at: Date.now() - t0,
        });
        return append(id, body);
      };
      const preview = createPreviewService({
        designs: createMemoryDesignStore(),
        drafts: createMemoryDraftPointer(),
        sessions: createMemoryPreviewSessionStore(),
        content: { current: () => Promise.resolve(content), get: () => Promise.resolve(content) },
        renderer,
        siteUrl: () => 'https://writer.example.com',
        defaultDesign: () => loadBundledDesign(),
        studioOrigin: 'https://studio.example.com',
        search: createPreviewSearchCache({ directory: scratch }),
      });
      const generations = createGenerationService({
        preview,
        store,
        model: () => model,
        strategy: 'tools',
        patchFormat: format === 'patch',
      });
      const { session } = await preview.open({ userId: 'writer', blogId: 'blog' });
      const started = await generations.start({
        previewSessionId: session.id,
        userId: 'writer',
        prompt,
      });
      const generation = await generations.finished(started.id);
      if (!generation) throw new Error('the generation did not finish');
      const result = await preview.source(session.id, 'writer');
      const final = await inspector.inspect(result, {
        routes: result.routes.slice(0, 2),
        viewports: [...DEFAULT_VIEWPORTS],
      });
      const shot = await inspector.inspect(result, {
        routes: result.routes.slice(0, 1),
        viewports: [{ width: 1440, height: 900 }],
        screenshots: 1,
      });
      const image = shot.screenshots[0];
      if (image)
        await writeFile(
          join(OUT, `p${String(index)}-${format}.jpg`),
          Buffer.from(image.data, 'base64'),
        );
      const results = ((lastContext as Context | null)?.messages ?? []).filter(
        (message) => message.role === 'toolResult' && message.toolName === 'apply_changes',
      );
      const text = (message: (typeof results)[number]) =>
        message.role === 'toolResult'
          ? message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
          : '';
      const first = (test: (event: (typeof seen)[number]) => boolean) =>
        seen.find(test)?.at ?? null;
      const errors = final.diagnostics.filter((item) => item.severity === 'error');
      const run: Run = {
        prompt: index,
        format,
        status: generation.status,
        error: generation.error ? `${generation.error.code}: ${generation.error.message}` : null,
        firstDeltaMs: first((event) => event.type === 'file.delta'),
        firstApplyMs: first(
          (event) => event.type === 'tool.started' && event.name === 'apply_changes',
        ),
        firstPreviewMs: generation.metrics.firstPreviewMs,
        durationMs: generation.metrics.durationMs,
        deltaEvents: seen.filter((event) => event.type === 'file.delta').length,
        applyCalls: seen.filter(
          (event) => event.type === 'tool.started' && event.name === 'apply_changes',
        ).length,
        validationFailures: generation.metrics.validationFailures,
        patchErrors: results.filter((message) =>
          text(message).includes('The patch could not be read'),
        ).length,
        modelCalls: generation.usage.modelCalls,
        inputTokens: generation.usage.inputTokens,
        outputTokens: generation.usage.outputTokens,
        finalErrors: errors.length,
        finalCodes: [...new Set(errors.map((item) => item.code))].sort(),
      };
      runs.push(run);
      await writeFile(join(OUT, 'runs.json'), `${JSON.stringify(runs, null, 2)}\n`, 'utf8');
      console.error(JSON.stringify(run));
    }
  }
} finally {
  await inspector.close();
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
}

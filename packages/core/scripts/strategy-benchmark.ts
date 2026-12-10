// Compares generation strategies with a real model (spec §17, §27): single-shot, tools, and
// tools with browser inspection. Every run is kept: failures and regressions count as much as
// successes. Each run's result is checked afterwards by the same independent browser inspection
// (the first two representative routes at 390, 768 and 1440 px), whatever the strategy.
//
// Usage: VIBELOG_AI_PROVIDER=<provider> VIBELOG_AI_MODEL=<model> \
//          tsx scripts/strategy-benchmark.ts [--repeats <n>] [--json <file>]
// The provider's key comes from its usual environment variable. It makes real, billed requests:
// 3 strategies × 4 tasks × repeats generations. It refuses to run without a provider and model.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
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
  type GenerationStrategy,
} from '../src/index.js';
import { createPlaywrightInspector } from '../src/inspection/index.js';

const { values } = parseArgs({
  options: { repeats: { type: 'string', default: '3' }, json: { type: 'string' } },
});
const provider = process.env.VIBELOG_AI_PROVIDER;
const modelId = process.env.VIBELOG_AI_MODEL;
if (!provider || !modelId) {
  console.error(
    'Set VIBELOG_AI_PROVIDER and VIBELOG_AI_MODEL (and the provider key): this benchmark needs a real model.',
  );
  process.exit(2);
}
const REPEATS = Number(values.repeats);

const TASKS = [
  { scope: 'style', prompt: 'Use a warm, earthy color palette.' },
  { scope: 'layout', prompt: 'Show the posts on the home page as a two-column grid of cards.' },
  {
    scope: 'layout',
    prompt: 'Make the header navigation horizontal on wide screens and keep it usable on phones.',
  },
  {
    scope: 'redesign',
    prompt: 'Redesign the blog as a minimal Swiss-style magazine with a bold masthead.',
  },
] as const;
const STRATEGIES: GenerationStrategy[] = ['single-shot', 'tools', 'tools-and-inspection'];

const content = await createContentSnapshot(
  await readSourceArtifact(join(import.meta.dirname, '..', 'fixtures', 'source')),
  { createdAt: new Date().toISOString() },
);
const scratch = await mkdtemp(join(tmpdir(), 'vibelog-strategy-benchmark-'));
const renderer = createRenderer();
const inspector = createPlaywrightInspector({ executablePath: process.env.CHROMIUM_PATH });
const model = createAgentModel(provider, modelId);

interface Run {
  strategy: GenerationStrategy;
  scope: string;
  prompt: string;
  repeat: number;
  status: string;
  error: string | null;
  durationMs: number | null;
  firstPreviewMs: number | null;
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  validationFailures: number;
  inspections: number;
  inspectionMs: number;
  screenshots: number;
  /** The independent check of what the writer ends up with. */
  finalErrors: number;
  finalWarnings: number;
  finalCodes: string[];
}
const runs: Run[] = [];

try {
  for (const strategy of STRATEGIES)
    for (const task of TASKS)
      for (let repeat = 1; repeat <= REPEATS; repeat += 1) {
        // A fresh blog per run: every run starts from the bundled design.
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
          store: createMemoryGenerationStore(),
          model: () => model,
          strategy,
          ...(strategy === 'tools-and-inspection' ? { inspector } : {}),
        });
        const { session } = await preview.open({ userId: 'writer', blogId: 'blog' });
        const started = await generations.start({
          previewSessionId: session.id,
          userId: 'writer',
          prompt: task.prompt,
        });
        const generation = await generations.finished(started.id);
        if (!generation) throw new Error('the generation did not finish');
        const result = await preview.source(session.id, 'writer');
        const final = await inspector.inspect(result, {
          routes: result.routes.slice(0, 2),
          viewports: [...DEFAULT_VIEWPORTS],
        });
        const errors = final.diagnostics.filter((item) => item.severity === 'error');
        const run: Run = {
          strategy,
          scope: task.scope,
          prompt: task.prompt,
          repeat,
          status: generation.status,
          error: generation.error?.code ?? null,
          durationMs: generation.metrics.durationMs,
          firstPreviewMs: generation.metrics.firstPreviewMs,
          ...generation.usage,
          validationFailures: generation.metrics.validationFailures,
          inspections: generation.metrics.inspections,
          inspectionMs: generation.metrics.inspectionMs,
          screenshots: generation.metrics.screenshots,
          finalErrors: errors.length,
          finalWarnings: final.diagnostics.length - errors.length,
          finalCodes: [...new Set(errors.map((item) => item.code))].sort(),
        };
        runs.push(run);
        console.error(
          `${strategy} | ${task.prompt} | #${String(repeat)}: ${run.status}${run.error ? ` (${run.error})` : ''}, ${String(run.durationMs ?? '?')} ms, final errors ${String(run.finalErrors)}`,
        );
      }
} finally {
  await inspector.close();
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
}

const median = (values: (number | null)[]) => {
  const items = values.filter((value) => value !== null);
  const sorted = [...items].sort((left, right) => left - right);
  return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] ?? Number.NaN) : Number.NaN;
};
console.log(
  `Model: ${provider}/${modelId}, ${String(REPEATS)} repeats per task, ${new Date().toISOString().slice(0, 10)}\n`,
);
console.log(
  '| Strategy | Runs | Completed | Final without browser errors | Median duration (ms) | Median model calls | Median tokens in / out | Validation failures | Inspections |',
);
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const strategy of STRATEGIES) {
  const own = runs.filter((run) => run.strategy === strategy);
  const sum = (pick: (run: Run) => number) => own.reduce((total, run) => total + pick(run), 0);
  console.log(
    `| ${strategy} | ${String(own.length)} | ${String(own.filter((run) => run.status === 'completed').length)} | ${String(own.filter((run) => run.finalErrors === 0).length)} | ${String(median(own.map((run) => run.durationMs)))} | ${String(median(own.map((run) => run.modelCalls)))} | ${String(median(own.map((run) => run.inputTokens)))} / ${String(median(own.map((run) => run.outputTokens)))} | ${String(sum((run) => run.validationFailures))} | ${String(sum((run) => run.inspections))} |`,
  );
}
if (values.json)
  await writeFile(
    values.json,
    `${JSON.stringify({ provider, model: modelId, repeats: REPEATS, runs }, null, 2)}\n`,
    'utf8',
  );

// Measures browser inspection (Phase 6) with real Chromium on the fixture blog and the bundled
// design. Prints a Markdown table for docs/benchmarks.md and, with --json, the raw numbers.
// Usage: tsx scripts/inspection-benchmark.ts [--samples <n>] [--json <file>]
// CHROMIUM_PATH selects the browser binary (Playwright's own otherwise).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { cpus, totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  closeSearch,
  createContentSnapshot,
  createMemoryDesignStore,
  createMemoryDraftPointer,
  createMemoryPreviewSessionStore,
  createPreviewSearchCache,
  createPreviewService,
  createRenderer,
  DEFAULT_VIEWPORTS,
  loadBundledDesign,
  readSourceArtifact,
  type InspectPreviewInput,
} from '../src/index.js';
import { createPlaywrightInspector } from '../src/inspection/index.js';
import { syntheticContent } from '../src/testing/synthetic.js';

const { values } = parseArgs({
  options: {
    samples: { type: 'string', default: '10' },
    json: { type: 'string' },
    // Synthetic posts in place of the fixture's six, to see whether blog size matters.
    posts: { type: 'string' },
  },
});
const SAMPLES = Number(values.samples);

const percentile = (items: number[], fraction: number) => {
  const sorted = [...items].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? Number.NaN;
};

const fixture = await readSourceArtifact(join(import.meta.dirname, '..', 'fixtures', 'source'));
const content = await createContentSnapshot(
  values.posts ? syntheticContent(fixture, Number(values.posts)) : fixture,
  { createdAt: new Date().toISOString() },
);
const scratch = await mkdtemp(join(tmpdir(), 'vibelog-inspection-benchmark-'));
const renderer = createRenderer();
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
const inspector = createPlaywrightInspector({
  executablePath: process.env.CHROMIUM_PATH,
  maxPages: 100,
});

interface Row {
  name: string;
  pages: number;
  screenshots: number;
  samples: number;
  p50: number;
  p95: number;
  diagnostics: number;
  screenshotBytes: number;
}
const rows: Row[] = [];
let coldMs = Number.NaN;

try {
  const { session } = await preview.open({ userId: 'writer', blogId: 'blog' });
  const source = await preview.source(session.id, 'writer');
  const post = source.routes.find((route) => route.startsWith('/blog/') && route !== '/blog/');
  // The platform's automatic inspection: the first two representative routes, three viewports.
  const automatic: InspectPreviewInput = {
    routes: source.routes.slice(0, 2),
    viewports: [...DEFAULT_VIEWPORTS],
  };
  const cases: [string, InspectPreviewInput][] = [
    [
      'One page (post, 390 px)',
      { routes: [post ?? '/'], viewports: [{ width: 390, height: 844 }] },
    ],
    ['Automatic: 2 routes × 3 viewports', automatic],
    ['Automatic + 2 screenshots', { ...automatic, screenshots: 2 }],
    [
      `Every representative route × 3 viewports (${String(source.routes.length)} routes)`,
      { routes: source.routes, viewports: [...DEFAULT_VIEWPORTS] },
    ],
  ];

  // Cold: the first inspection launches the browser.
  const cold = performance.now();
  await inspector.inspect(source, automatic);
  coldMs = Math.round(performance.now() - cold);

  for (const [name, input] of cases) {
    const durations: number[] = [];
    let diagnostics = 0;
    let bytes = 0;
    let pages = 0;
    let shots = 0;
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const result = await inspector.inspect(source, input);
      durations.push(result.durationMs);
      diagnostics = result.diagnostics.length;
      pages = result.pages.length;
      shots = result.screenshots.length;
      bytes = result.screenshots.reduce((sum, shot) => sum + shot.bytes, 0);
    }
    rows.push({
      name,
      pages,
      screenshots: shots,
      samples: SAMPLES,
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      diagnostics,
      screenshotBytes: bytes,
    });
  }
} finally {
  await inspector.close();
  await renderer.close();
  await closeSearch();
  await rm(scratch, { recursive: true, force: true });
}

console.log(`- Date: ${new Date().toISOString().slice(0, 10)}`);
console.log(
  `- Node ${process.version}; CPU: ${cpus()[0]?.model ?? '?'} × ${String(cpus().length)}, memory ${String(Math.round(totalmem() / 2 ** 30))} GiB`,
);
console.log(`- Cold start (browser launch + automatic inspection): ${String(coldMs)} ms\n`);
console.log(
  '| Inspection | Pages | Screenshots | p50 / p95 (ms) | Diagnostics | Screenshot bytes |',
);
console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
for (const row of rows)
  console.log(
    `| ${row.name} | ${String(row.pages)} | ${String(row.screenshots)} | ${String(row.p50)} / ${String(row.p95)} | ${String(row.diagnostics)} | ${row.screenshotBytes ? String(row.screenshotBytes) : '—'} |`,
  );
if (values.json)
  await writeFile(values.json, `${JSON.stringify({ coldMs, rows }, null, 2)}\n`, 'utf8');

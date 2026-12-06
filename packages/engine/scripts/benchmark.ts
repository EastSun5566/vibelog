// Measures the V3 engine on synthetic blogs of 10, 100 and 1,000 posts and writes the
// results to docs/benchmarks.md. Each size runs in its own process so peak RSS is per size.
// Usage: tsx scripts/benchmark.ts            (all sizes, writes the report)
//        tsx scripts/benchmark.ts --size 100 (one size, prints JSON)
//        tsx scripts/benchmark.ts --v2 100   (the current Astro build on the same posts, prints JSON)
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSite,
  closeSearch,
  compileDesign,
  createContentSnapshot,
  createRouteManifest,
  loadBundledDesign,
  readSourceArtifact,
  renderPage,
} from '../src/index.js';
import { syntheticContent, syntheticPost } from './synthetic.js';

const SIZES = [10, 100, 1000];
const RENDER_SAMPLES = 200;
const SITE = 'https://writer.example.com';

interface Row {
  size: number;
  routes: number;
  contentMs: number;
  compileMs: number;
  postP50: number;
  postP95: number;
  homeP50: number;
  homeP95: number;
  buildMs: number;
  renderMs: number;
  filesMs: number;
  searchMs: number;
  files: number;
  peakRssMb: number;
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? Number.NaN;
}

async function time<T>(work: () => T | Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await work();
  return { value, ms: performance.now() - started };
}

async function measure(size: number): Promise<Row> {
  const fixture = await readSourceArtifact(join(import.meta.dirname, '..', 'fixtures', 'source'));
  const raw = syntheticContent(fixture, size);
  const content = await time(() =>
    createContentSnapshot(raw, { createdAt: '2026-01-01T00:00:00.000Z' }),
  );
  const design = await loadBundledDesign();
  const compile = await time(() => compileDesign(design));
  const { routes } = createRouteManifest(content.value);
  const post = routes.find((route) => route.kind === 'post');
  const home = routes.find((route) => route.kind === 'home');
  if (!post || !home) throw new Error('Synthetic site has no post or home route');

  const samples: Record<'post' | 'home', number[]> = { post: [], home: [] };
  for (const [kind, route] of [
    ['post', post],
    ['home', home],
  ] as const) {
    // Warm-up renders are discarded so JIT compilation is not counted as render time.
    for (let index = 0; index < 20; index++)
      await renderPage({
        content: content.value,
        design,
        route,
        siteUrl: SITE,
        mode: 'preview',
        basePath: '/s/t/',
      });
    for (let index = 0; index < RENDER_SAMPLES; index++) {
      const { ms } = await time(() =>
        renderPage({
          content: content.value,
          design,
          route,
          siteUrl: SITE,
          mode: 'preview',
          basePath: '/s/t/',
        }),
      );
      samples[kind].push(ms);
    }
  }

  const output = await mkdtemp(join(tmpdir(), 'vibelog-benchmark-'));
  try {
    const build = await time(() =>
      buildSite({ content: content.value, design, siteUrl: SITE, outputDir: output }),
    );
    return {
      size,
      routes: routes.length,
      contentMs: content.ms,
      compileMs: compile.ms,
      postP50: percentile(samples.post, 0.5),
      postP95: percentile(samples.post, 0.95),
      homeP50: percentile(samples.home, 0.5),
      homeP95: percentile(samples.home, 0.95),
      buildMs: build.ms,
      renderMs: build.value.timings.render,
      filesMs: build.value.timings.files,
      searchMs: build.value.timings.search,
      files: build.value.files.length,
      // resourceUsage().maxRSS is in kilobytes and covers the whole process lifetime.
      peakRssMb: process.resourceUsage().maxRSS / 1024,
    };
  } finally {
    await closeSearch();
    await rm(output, { recursive: true, force: true });
  }
}

/** The V2 baseline: core's Astro build of the same synthetic posts, from a frozen source artifact. */
async function measureV2(size: number): Promise<{ size: number; buildMs: number }> {
  const { ContentSourceName, DEFAULT_DESIGN_V2, buildBlog, createDevBuilder, writeSourceSnapshot } =
    await import('@vibelog/core');
  const work = await mkdtemp(join(tmpdir(), 'vibelog-benchmark-v2-'));
  try {
    const posts = Array.from({ length: size }, (_, index) => {
      const post = syntheticPost(index + 1);
      return {
        id: post.slug,
        slug: post.slug,
        title: post.title,
        date: post.publishedAt,
        tags: post.tags.map((tag) => tag.name),
        content: post.markdown,
      };
    });
    await writeFile(
      join(work, 'vibelog.config.json'),
      JSON.stringify({
        site: { title: 'Benchmark', description: 'Benchmark', language: 'zh-Hant' },
      }),
    );
    const builder = createDevBuilder({
      root: work,
      contentSource: {
        name: ContentSourceName.HACKMD,
        getPosts: () => Promise.resolve({ posts }),
        getAuthor: () => Promise.resolve({ name: 'Author', bio: 'Bio' }),
      },
    });
    await builder.prepare({ installDependencies: false });
    await writeSourceSnapshot(
      builder.vibelogDir,
      join(work, 'source'),
      await builder.fetchContent({ excludedSlugs: [] }),
    );
    const build = await time(() =>
      buildBlog({
        sourceDir: join(work, 'source'),
        design: DEFAULT_DESIGN_V2,
        workDir: join(work, 'compile'),
        outDir: join(work, 'compile', 'dist'),
        site: SITE,
      }),
    );
    return { size, buildMs: build.ms };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function runChild(flag: '--size' | '--v2', size: number): unknown {
  // Each measurement runs in a fresh process (through tsx, like this one) so peak RSS is per size.
  const json = execFileSync(
    process.execPath,
    [...process.execArgv, import.meta.filename, flag, String(size)],
    {
      encoding: 'utf8',
    },
  );
  return JSON.parse(json.trim().split('\n').at(-1) ?? 'null');
}

const sizeFlag = process.argv.indexOf('--size');
const v2Flag = process.argv.indexOf('--v2');
if (sizeFlag !== -1) {
  console.log(JSON.stringify(await measure(Number(process.argv[sizeFlag + 1]))));
} else if (v2Flag !== -1) {
  console.log(JSON.stringify(await measureV2(Number(process.argv[v2Flag + 1]))));
} else {
  const rows = SIZES.map((size) => {
    const row = {
      ...(runChild('--size', size) as Row),
      v2BuildMs: (runChild('--v2', size) as { buildMs: number }).buildMs,
    };
    console.error(
      `${String(size)} posts: V3 build ${row.buildMs.toFixed(0)} ms, V2 build ${row.v2BuildMs.toFixed(0)} ms`,
    );
    return row;
  });
  const fixed = (value: number, digits = 1) => value.toFixed(digits);
  const { dependencies } = JSON.parse(
    await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
  ) as {
    dependencies: Record<string, string>;
  };
  const pagefind = dependencies.pagefind ?? 'unknown';
  const report = `# V3 engine benchmarks

Measured by \`pnpm --filter @vibelog/engine benchmark\` (\`packages/engine/scripts/benchmark.ts\`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: ${new Date().toISOString().slice(0, 10)}
- Node ${process.version}, Pagefind ${pagefind}
- CPU: ${cpus()[0]?.model ?? 'unknown'} × ${String(cpus().length)}, memory ${(totalmem() / 1024 ** 3).toFixed(0)} GiB
- Content: synthetic posts (\`scripts/synthetic.ts\`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled \`default\` workspace
- Page renders run in the main thread (no worker isolation yet), preview mode, design compile cached; ${String(RENDER_SAMPLES)} samples after 20 warm-up renders

| Posts | Routes | Content snapshot (ms) | Design compile, cold (ms) | Post render p50 / p95 (ms) | Home render p50 / p95 (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows
  .map(
    (row) =>
      `| ${String(row.size)} | ${String(row.routes)} | ${fixed(row.contentMs, 0)} | ${fixed(row.compileMs)} | ${fixed(row.postP50, 2)} / ${fixed(row.postP95, 2)} | ${fixed(row.homeP50, 2)} / ${fixed(row.homeP95, 2)} | ${fixed(row.buildMs, 0)} | ${fixed(row.renderMs, 0)} / ${fixed(row.filesMs, 0)} / ${fixed(row.searchMs, 0)} | ${fixed(row.peakRssMb, 0)} |`,
  )
  .join('\n')}

## Against the current V2 (Astro) build

Same synthetic posts. V2 converts Markdown inside its Astro build, so its time compares with V3's content snapshot plus full build; after a design-only change V3 reuses the snapshot and only the full build runs again. V2 renders in a forked process, so its memory is not comparable and is not reported.

| Posts | V2 Astro build (ms) | V3 snapshot + build (ms) | V3 build, snapshot reused (ms) |
| ---: | ---: | ---: | ---: |
${rows.map((row) => `| ${String(row.size)} | ${fixed(row.v2BuildMs, 0)} | ${fixed(row.contentMs + row.buildMs, 0)} | ${fixed(row.buildMs, 0)} |`).join('\n')}

## Notes

- *Content snapshot*: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- *Full build*: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Not measured here: worker-thread isolation overhead, S3 upload, and browser inspection.
`;
  const path = join(import.meta.dirname, '..', '..', '..', 'docs', 'benchmarks.md');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, report);
  console.error(`Wrote ${path}`);
}

// Measures the V3 engine on synthetic blogs of 10, 100 and 1,000 posts and writes the
// results to docs/benchmarks.md. Each size runs in its own process so peak RSS is per size.
// Usage: tsx scripts/benchmark.ts            (all sizes, writes the report)
//        tsx scripts/benchmark.ts --size 100 (one size, prints JSON)
//        tsx scripts/benchmark.ts --v2 100   (the current Astro build on the same posts, prints JSON)
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSite,
  closeSearch,
  createContentSnapshot,
  createMemoryPostCache,
  createRenderer,
  createRouteManifest,
  loadBundledDesign,
  readSourceArtifact,
  scanRelease,
  validateRelease,
  type Renderer,
  type RenderPageInput,
} from '../src/index.js';
import { syntheticContent, syntheticPost } from '../src/testing/synthetic.js';

const SIZES = [10, 100, 1000];
const RENDER_SAMPLES = 200;
const SITE = 'https://writer.example.com';

interface Row {
  size: number;
  routes: number;
  contentMs: number;
  reimportMs: number;
  compileMs: number;
  processStartMs: number;
  postP50: number;
  postP95: number;
  homeP50: number;
  homeP95: number;
  inlinePostP50: number;
  inlinePostP95: number;
  cachedP50: number;
  cachedP95: number;
  buildMs: number;
  renderMs: number;
  filesMs: number;
  searchMs: number;
  files: number;
  releaseFiles: number;
  releaseBytes: number;
  validateMs: number;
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

/** p50 and p95 of RENDER_SAMPLES renders, after 20 discarded warm-up renders (JIT, first loads). */
async function sample(renderer: Renderer, input: RenderPageInput): Promise<[number, number]> {
  for (let index = 0; index < 20; index++) await renderer.renderPage(input);
  const samples: number[] = [];
  for (let index = 0; index < RENDER_SAMPLES; index++)
    samples.push((await time(() => renderer.renderPage(input))).ms);
  return [percentile(samples, 0.5), percentile(samples, 0.95)];
}

async function measure(size: number): Promise<Row> {
  const fixture = await readSourceArtifact(join(import.meta.dirname, '..', 'fixtures', 'source'));
  const raw = syntheticContent(fixture, size);
  const cache = createMemoryPostCache();
  const content = await time(() =>
    createContentSnapshot(raw, { createdAt: '2026-01-01T00:00:00.000Z', cache }),
  );
  // A re-import after one note changed: every other post comes from the cache.
  const [first, ...others] = raw.posts;
  if (!first) throw new Error('Synthetic site has no posts');
  const edited = {
    ...raw,
    posts: [{ ...first, markdown: `${first.markdown}\n\nEdited.\n` }, ...others],
  };
  const reimport = await time(() =>
    createContentSnapshot(edited, { createdAt: '2026-01-01T00:00:00.000Z', cache }),
  );
  const design = await loadBundledDesign();
  // Page cache off: every render is a cache miss with the design already checked, which is what
  // a preview does after each content or design edit.
  const isolated = createRenderer({ size: 1, pageCacheBytes: 0 });
  const inline = createRenderer({ isolation: 'inline', pageCacheBytes: 0 });
  const cached = createRenderer({ size: 1 });
  try {
    // The first job starts the render process and checks the design there.
    const start = await time(() => isolated.compile(design));
    const compile = await time(() => inline.compile(design));
    const { routes } = inline.routes(content.value);
    const post = routes.find((route) => route.kind === 'post');
    const home = routes.find((route) => route.kind === 'home');
    if (!post || !home) throw new Error('Synthetic site has no post or home route');
    const input = (route: typeof post): RenderPageInput => ({
      content: content.value,
      design,
      route,
      siteUrl: SITE,
      mode: 'preview',
      basePath: '/s/t/',
    });
    const [postP50, postP95] = await sample(isolated, input(post));
    const [homeP50, homeP95] = await sample(isolated, input(home));
    const [inlinePostP50, inlinePostP95] = await sample(inline, input(post));
    const [cachedP50, cachedP95] = await sample(cached, input(post));
    return {
      ...(await build(size, content.value, design)),
      routes: routes.length,
      contentMs: content.ms,
      reimportMs: reimport.ms,
      compileMs: compile.ms,
      processStartMs: start.ms,
      postP50,
      postP95,
      homeP50,
      homeP95,
      inlinePostP50,
      inlinePostP95,
      cachedP50,
      cachedP95,
      // resourceUsage().maxRSS is in kilobytes and covers the whole process lifetime; render
      // processes are not included.
      peakRssMb: process.resourceUsage().maxRSS / 1024,
    };
  } finally {
    await Promise.all([isolated.close(), inline.close(), cached.close()]);
  }
}

async function build(
  size: number,
  content: Awaited<ReturnType<typeof createContentSnapshot>>,
  design: Awaited<ReturnType<typeof loadBundledDesign>>,
): Promise<
  Pick<
    Row,
    | 'size'
    | 'buildMs'
    | 'renderMs'
    | 'filesMs'
    | 'searchMs'
    | 'files'
    | 'releaseFiles'
    | 'releaseBytes'
    | 'validateMs'
  >
> {
  const output = await mkdtemp(join(tmpdir(), 'vibelog-benchmark-'));
  try {
    // buildSite's own renderer: render processes, default pool size.
    const build = await time(() =>
      buildSite({ content, design, siteUrl: SITE, outputDir: output }),
    );
    // What publishSite does before uploading: hash every file and validate the release.
    const validation = await time(async () => {
      const scanned = await scanRelease(output);
      const diagnostics = await validateRelease(output, scanned.manifest, {
        content,
        routes: createRouteManifest(content).routes,
        designCssPath: build.value.designCssPath,
        search: true,
      });
      if (diagnostics.some((item) => item.severity === 'error'))
        throw new Error(`The benchmark release is invalid: ${diagnostics[0]?.code ?? ''}`);
      return scanned.manifest;
    });
    return {
      size,
      releaseFiles: validation.value.files.length,
      releaseBytes: validation.value.totalBytes,
      validateMs: validation.ms,
      buildMs: build.ms,
      renderMs: build.value.timings.render,
      filesMs: build.value.timings.files,
      searchMs: build.value.timings.search,
      files: build.value.files.length,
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
  const report = `## Engine: content, build and render

Measured by \`pnpm --filter @vibelog/engine benchmark\` (\`packages/engine/scripts/benchmark.ts\`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: ${new Date().toISOString().slice(0, 10)}
- Node ${process.version}, Pagefind ${pagefind}
- CPU: ${cpus()[0]?.model ?? 'unknown'} × ${String(cpus().length)}, memory ${(totalmem() / 1024 ** 3).toFixed(0)} GiB
- Content: synthetic posts (\`src/testing/synthetic.ts\`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled \`default\` workspace
- Renders: preview mode, ${String(RENDER_SAMPLES)} samples after 20 warm-up renders, design already checked

### Content and full build

| Posts | Routes | Content snapshot (ms) | Re-import, one post changed (ms) | Design compile, cold (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS of the parent (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows
  .map(
    (row) =>
      `| ${String(row.size)} | ${String(row.routes)} | ${fixed(row.contentMs, 0)} | ${fixed(row.reimportMs, 0)} | ${fixed(row.compileMs)} | ${fixed(row.buildMs, 0)} | ${fixed(row.renderMs, 0)} / ${fixed(row.filesMs, 0)} / ${fixed(row.searchMs, 0)} | ${fixed(row.peakRssMb, 0)} |`,
  )
  .join('\n')}

### Release (publish before upload)

What \`publishSite\` checks before anything is uploaded: every file hashed for the manifest, every
page parsed again for the document check, links resolved and the design CSS checked.

| Posts | Files | Release size (MiB) | Scan + validate (ms) |
| ---: | ---: | ---: | ---: |
${rows
  .map(
    (row) =>
      `| ${String(row.size)} | ${String(row.releaseFiles)} | ${fixed(row.releaseBytes / 1024 ** 2, 2)} | ${fixed(row.validateMs, 0)} |`,
  )
  .join('\n')}

### One page (preview latency)

*Isolated* is the production path: the design's templates run in a sandboxed render process.
*Inline* renders the same page in the calling process, so the difference is the isolation
overhead (IPC and copying the workspace and context). *Cached* is a page cache hit.

| Posts | Render process start + first design check (ms) | Post, isolated p50 / p95 (ms) | Home, isolated p50 / p95 (ms) | Post, inline p50 / p95 (ms) | Post, cached p50 / p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
${rows
  .map(
    (row) =>
      `| ${String(row.size)} | ${fixed(row.processStartMs, 0)} | ${fixed(row.postP50, 2)} / ${fixed(row.postP95, 2)} | ${fixed(row.homeP50, 2)} / ${fixed(row.homeP95, 2)} | ${fixed(row.inlinePostP50, 2)} / ${fixed(row.inlinePostP95, 2)} | ${fixed(row.cachedP50, 3)} / ${fixed(row.cachedP95, 3)} |`,
  )
  .join('\n')}

### Against the current V2 (Astro) build

Same synthetic posts. V2 converts Markdown inside its Astro build, so its time compares with V3's content snapshot plus full build; after a design-only change V3 reuses the snapshot and only the full build runs again. V2 renders in a forked process, so its memory is not comparable and is not reported.

| Posts | V2 Astro build (ms) | V3 snapshot + build (ms) | V3 build, snapshot reused (ms) |
| ---: | ---: | ---: | ---: |
${rows.map((row) => `| ${String(row.size)} | ${fixed(row.v2BuildMs, 0)} | ${fixed(row.contentMs + row.buildMs, 0)} | ${fixed(row.buildMs, 0)} |`).join('\n')}

### Notes

- *Content snapshot*: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- *Re-import*: the same import again with one post's Markdown changed and a warm post cache (\`createContentSnapshot\`'s \`cache\`), so only that post goes through the Markdown pipeline.
- *Full build*: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Render processes run from the TypeScript sources here (Node's type stripping); built code starts slightly faster.
- *Release* files and size include the Pagefind index.
- Not measured here: S3 upload and browser inspection (below).
`;
  // Only this script's section: the Studio, inspection and application sections come from
  // their own scripts.
  const path = join(import.meta.dirname, '..', '..', '..', 'docs', 'benchmarks.md');
  const start = '<!-- benchmark:engine -->';
  const end = '<!-- /benchmark:engine -->';
  const current = await readFile(path, 'utf8');
  const from = current.indexOf(start);
  const to = current.indexOf(end);
  if (from < 0 || to < from) throw new Error(`${path} has no ${start} section`);
  await writeFile(
    path,
    `${current.slice(0, from)}${start}\n${report.trim()}\n${end}${current.slice(to + end.length)}`,
  );
  console.error(`Wrote ${path}`);
}

// Measures the application path on synthetic blogs of 10, 100 and 1,000 posts: the worker's sync
// and publish operations, and Studio work through the Postgres stores, with the production
// renderer (sandboxed render processes). Artifacts go to a local directory laid out like the
// bucket, so upload time here is local disk, not S3.
//
// Usage: BENCHMARK_DATABASE_URL=postgresql://… tsx scripts/benchmark.ts            (writes the report)
//        BENCHMARK_DATABASE_URL=postgresql://… tsx scripts/benchmark.ts --size 100 (prints JSON)
// The database must be a disposable one: the script migrates it, and creates and deletes a user.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ContentSourceName, type ContentSource } from '@vibelog/engine';
import { syntheticPost } from '@vibelog/engine/testing';
import { FilesystemArtifactStore } from '../src/adapters/filesystem-artifact-store.js';
import { loadWorkerConfig } from '../src/config.js';
import { AppDatabase, type OperationRecord } from '../src/database.js';
import { AppOperationExecutor } from '../src/jobs.js';
import { user } from '../src/schema.js';
import { createV3Runtime } from '../src/v3/runtime.js';

const SIZES = [10, 100, 1000];
const EDIT_SAMPLES = 20;
const PAGE_SAMPLES = 30;
const THEME = 'styles/theme.css';

interface Row {
  size: number;
  syncMs: number;
  resyncMs: number;
  openMs: number;
  pageColdP50: number;
  pageColdP95: number;
  pageCachedP50: number;
  pageCachedP95: number;
  editP50: number;
  editP95: number;
  saveMs: number;
  publishMs: number;
  releaseFiles: number;
  releaseBytes: number;
  peakRssMb: number;
}

const percentile = (values: number[], fraction: number) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? Number.NaN;
};
async function time<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await work();
  return { value, ms: performance.now() - started };
}

/** The synthetic posts, as the HackMD source hands them to a sync. */
function source(size: number, changed: { slug: string | null }): () => ContentSource {
  const posts = Array.from({ length: size }, (_, index) => {
    const post = syntheticPost(index + 1);
    return {
      id: post.slug,
      slug: post.slug,
      title: post.title,
      date: post.publishedAt,
      tags: post.tags.map((tag) => tag.name),
      content:
        changed.slug === post.slug ? `${post.markdown}\n\nAn added paragraph.` : post.markdown,
    };
  });
  return () => ({
    name: ContentSourceName.HACKMD,
    getAuthor: () => Promise.resolve({ name: 'Author', bio: 'Bio' }),
    getPosts: () => Promise.resolve({ posts }),
  });
}

async function directorySize(path: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const entry of await readdir(path, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    files += 1;
    bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return { files, bytes };
}

async function measure(size: number, url: string): Promise<Row> {
  const database = new AppDatabase(url);
  await migrate(database.db, {
    migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
  });
  const directory = await mkdtemp(join(tmpdir(), 'vibelog-app-benchmark-'));
  const userId = randomUUID();
  const config = loadWorkerConfig({
    DATABASE_URL: url,
    OBJECT_STORE: 'filesystem',
    OBJECT_STORE_DIRECTORY: join(directory, 'objects'),
    APP_ORIGIN: 'https://vibelog.test',
  });
  const artifacts = new FilesystemArtifactStore(join(directory, 'objects'));
  const v3 = createV3Runtime({
    database,
    artifacts,
    config,
    studioOrigin: config.appOrigin,
    scheduleGenerations: false,
  });
  const changed = { slug: null as string | null };
  let posts = source(size, changed);
  const executor = new AppOperationExecutor(database, artifacts, config, v3, {
    contentSource: () => posts(),
  });
  const run = async (operation: OperationRecord | null) => {
    if (!operation) throw new Error('No operation was queued');
    await executor.execute(operation.id);
    const done = await database.getOperation(operation.id);
    if (done?.status !== 'succeeded') throw new Error(done?.errorMessage ?? 'Operation failed');
    return done;
  };
  try {
    await database.db
      .insert(user)
      .values({ id: userId, name: 'Bench', email: `${userId}@example.com` });
    const created = await database.createBlog(userId, `bench-${userId.slice(0, 8)}`, 'bench');
    const blogId = created.blog.id;

    // Sync: read the posts, store the source artifact, import the content snapshot.
    const sync = await time(() => run(created.operation));
    await database.verifyBlogHackmd(userId, blogId, 'bench');
    // Again with one post changed: the post cache skips the others.
    changed.slug = syntheticPost(1).slug;
    posts = source(size, changed);
    const resync = await time(async () =>
      run(await database.createSyncOperation(userId, blogId, { intent: 'content' })),
    );

    const blog = await database.getBlog(blogId);
    if (!blog) throw new Error('Blog missing');
    await v3.prepare(blog);
    // Open: the Studio session (content, draft design, a capability token).
    const opened = await time(() => v3.preview.open({ userId, blogId }));
    const { token, session } = opened.value;
    const page = (sequence: number, path: string) =>
      time(() =>
        v3.preview.resolve({ token, sequence, path, basePath: `/s/${token}/${String(sequence)}` }),
      );
    // A page not rendered yet in this session (a different post each time), then a cache hit.
    const cold: number[] = [];
    // 7 shares no factor with the sizes, so every sample is a different post.
    for (let index = 1; index <= Math.min(PAGE_SAMPLES, size); index++) {
      const slug = syntheticPost(((index * 7) % size) + 1).slug;
      const { value, ms } = await page(session.sequence, `/blog/${slug}/`);
      if (value.kind !== 'page' || value.status !== 200)
        throw new Error(`No page for ${slug}: ${JSON.stringify(value).slice(0, 400)}`);
      cold.push(ms);
    }
    const cached: number[] = [];
    for (let index = 0; index < PAGE_SAMPLES; index++)
      cached.push((await page(session.sequence, '/')).ms);

    // An edit: the transaction (design compiled, one route of each kind checked) and the next
    // preview of the current page, which is what the writer waits for.
    let sequence = session.sequence;
    const edits: number[] = [];
    for (let index = 0; index < EDIT_SAMPLES + 3; index++) {
      const current = await v3.preview.get(session.id, userId);
      const { ms } = await time(async () => {
        const { result, session: next } = await v3.preview.apply(session.id, userId, {
          expectedSequence: sequence,
          changes: [
            {
              type: 'write',
              path: THEME,
              content: `${current.files[THEME] ?? ''}\nbody { --bench: ${String(index)}; }\n`,
            },
          ],
        });
        if (!result.ok) throw new Error(result.diagnostics[0]?.message);
        sequence = next.sequence;
        const shown = await v3.preview.resolve({
          token,
          sequence,
          path: '/',
          basePath: `/s/${token}/${String(sequence)}`,
        });
        if (shown.kind !== 'page') throw new Error(`Preview not shown: ${shown.kind}`);
      });
      if (index >= 3) edits.push(ms);
    }
    const save = await time(() =>
      v3.preview.save(session.id, userId, { expectedSequence: sequence }),
    );

    // Publish: build every route and file, the search index, validate, write the artifact and
    // make it live, run as the worker runs it.
    const publish = await time(async () =>
      run(await database.createV3PublishOperation(userId, blogId, { expectedLiveId: null })),
    );
    const releaseId = String(publish.value.result?.releaseId);
    const release = await directorySize(join(directory, 'objects', 'artifacts', releaseId));

    return {
      size,
      syncMs: sync.ms,
      resyncMs: resync.ms,
      openMs: opened.ms,
      pageColdP50: percentile(cold, 0.5),
      pageColdP95: percentile(cold, 0.95),
      pageCachedP50: percentile(cached, 0.5),
      pageCachedP95: percentile(cached, 0.95),
      editP50: percentile(edits, 0.5),
      editP95: percentile(edits, 0.95),
      saveMs: save.ms,
      publishMs: publish.ms,
      releaseFiles: release.files,
      releaseBytes: release.bytes,
      peakRssMb: process.resourceUsage().maxRSS / 1024,
    };
  } finally {
    await v3.close();
    await database.db.delete(user).where(eq(user.id, userId));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const fixed = (value: number, digits = 0) => value.toFixed(digits);

/** Replaces this script's part of docs/benchmarks.md, between its markers. */
async function writeSection(body: string) {
  const path = fileURLToPath(new URL('../../../docs/benchmarks.md', import.meta.url));
  const start = '<!-- benchmark:app -->';
  const end = '<!-- /benchmark:app -->';
  const current = await readFile(path, 'utf8');
  const from = current.indexOf(start);
  const to = current.indexOf(end);
  const section = `${start}\n${body.trim()}\n${end}`;
  const next =
    from >= 0 && to > from
      ? `${current.slice(0, from)}${section}${current.slice(to + end.length)}`
      : `${current.trimEnd()}\n\n${section}\n`;
  await writeFile(path, next);
  console.error(`Wrote ${path}`);
}

function report(rows: Row[]): string {
  const version = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  return `
## Application: sync, Studio and publish

Measured by \`pnpm --filter @vibelog/app benchmark\` (\`packages/app/scripts/benchmark.ts\`), through
the worker's operations and the Studio's Postgres stores, with the production renderer (sandboxed
render processes). Numbers are from one run; rerun the script to compare.

- Date: ${new Date().toISOString().slice(0, 10)}, commit ${version}
- Node ${process.version}, PostgreSQL on the same machine, CPU: ${cpus()[0]?.model ?? 'unknown'} × ${String(cpus().length)}, memory ${fixed(totalmem() / 2 ** 30)} GiB
- Content: the same synthetic posts as above, handed to the sync as HackMD notes
- Artifacts: a local directory laid out like the bucket. Writing it stands in for the S3 upload,
  which is not measured here.
- Each size runs in its own process; peak RSS is that process's.

| Posts | Sync (ms) | Re-sync, one post changed (ms) | Studio open (ms) | Preview page, not rendered yet p50 / p95 (ms) | Preview page, cached p50 / p95 (ms) | Edit to new preview p50 / p95 (ms) | Save (ms) | Publish (ms) | Release files / size (MiB) | Peak RSS (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows
  .map(
    (row) =>
      `| ${String(row.size)} | ${fixed(row.syncMs)} | ${fixed(row.resyncMs)} | ${fixed(row.openMs)} | ${fixed(row.pageColdP50, 1)} / ${fixed(row.pageColdP95, 1)} | ${fixed(row.pageCachedP50, 2)} / ${fixed(row.pageCachedP95, 2)} | ${fixed(row.editP50, 1)} / ${fixed(row.editP95, 1)} | ${fixed(row.saveMs)} | ${fixed(row.publishMs)} | ${String(row.releaseFiles)} / ${fixed(row.releaseBytes / 2 ** 20, 2)} | ${fixed(row.peakRssMb)} |`,
  )
  .join('\n')}

- *Sync*: the whole operation as the worker runs it: reading the notes (from memory here, so no
  HackMD latency), writing the source artifact, the content snapshot (Markdown to HTML for every
  post) and storing it.
- *Studio open*: content, draft design and a new session (the render processes are already
  running, as they are in a web process that has served a request).
- *Preview page, not rendered yet*: \`resolve\` of a post page the session has not rendered,
  ${String(PAGE_SAMPLES)} different posts (10 with 10 posts). *Cached*: the same page again.
- *Edit to new preview*: one CSS change through \`apply\` (the transaction: design compiled and one
  route of each kind rendered and checked, the session stored) and the new sequence's home page.
  ${String(EDIT_SAMPLES)} samples after 3 warm-up edits. The Studio's 250 ms typing pause and the
  browser are not included; the Studio section above measures those.
- *Publish*: the operation from claim to live: every route, files, search index, release checks,
  writing the artifact and activating it.
`;
}

const sizeFlag = process.argv.indexOf('--size');
const url = process.env.BENCHMARK_DATABASE_URL;
if (!url) throw new Error('Set BENCHMARK_DATABASE_URL to a disposable database');
if (sizeFlag >= 0) {
  console.log(JSON.stringify(await measure(Number(process.argv[sizeFlag + 1]), url)));
} else {
  const rows: Row[] = [];
  for (const size of SIZES) {
    const json = execFileSync(
      process.execPath,
      [...process.execArgv, import.meta.filename, '--size', String(size)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const row = JSON.parse(json.trim().split('\n').at(-1) ?? 'null') as Row;
    console.error(JSON.stringify(row));
    rows.push(row);
  }
  await writeSection(report(rows));
}

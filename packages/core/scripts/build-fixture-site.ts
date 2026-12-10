// Builds the fixture blog with the bundled default design into a directory, for manual review
// and the browser smoke test. With --release, publishes it instead into a directory release host
// (validated, uploaded, recorded, activated) and the site is served from `<host>/<blog>/current`.
// Usage: tsx scripts/build-fixture-site.ts [--release] <output-dir> [synthetic-post-count]
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  buildSite,
  closeSearch,
  createContentSnapshot,
  createDirectoryReleaseHost,
  loadBundledDesign,
  publishSite,
  readSourceArtifact,
} from '../src/index.js';
import { syntheticContent } from '../src/testing/synthetic.js';

const args = process.argv.slice(2);
const release = args[0] === '--release';
if (release) args.shift();
const outputDir = resolve(args[0] ?? 'site');
const siteUrl = process.env.SITE_URL ?? 'https://writer.example.com';
const count = args[1];

if (!release) await rm(outputDir, { recursive: true, force: true });
const fixture = await readSourceArtifact(join(import.meta.dirname, '..', 'fixtures', 'source'));
const raw = count ? syntheticContent(fixture, Number(count)) : fixture;
const content = await createContentSnapshot(raw, { createdAt: new Date().toISOString() });
try {
  if (release) {
    const blogId = count ? `synthetic-${count}` : 'fixture';
    const host = createDirectoryReleaseHost(outputDir);
    const result = await publishSite({
      blogId,
      content,
      contentSnapshotId: content.id,
      design: await loadBundledDesign(),
      designRevisionId: 'bundled-default',
      siteUrl,
      store: host.store,
      registry: host.registry,
    });
    console.log(
      `release ${result.release.id}: ${String(result.release.files)} files, ${String(result.release.totalBytes)} bytes -> ${host.currentPath(blogId)}`,
    );
    for (const warning of result.warnings) console.warn(`${warning.code}: ${warning.message}`);
  } else {
    const result = await buildSite({
      content,
      design: await loadBundledDesign(),
      siteUrl,
      outputDir,
    });
    console.log(
      `${String(result.pages)} pages, ${String(result.files.length)} files -> ${outputDir}`,
    );
    for (const warning of result.warnings) console.warn(`${warning.code}: ${warning.message}`);
  }
} finally {
  await closeSearch();
}

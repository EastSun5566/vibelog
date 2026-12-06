// Builds the fixture blog with the bundled default design into a directory, for manual review
// and the browser smoke test.
// Usage: tsx scripts/build-fixture-site.ts <output-dir> [synthetic-post-count]
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  buildSite,
  closeSearch,
  createContentSnapshot,
  loadBundledDesign,
  readSourceArtifact,
} from '../src/index.js';
import { syntheticContent } from './synthetic.js';

const outputDir = resolve(process.argv[2] ?? 'site');
const siteUrl = process.env.SITE_URL ?? 'https://writer.example.com';
const count = process.argv[3];

await rm(outputDir, { recursive: true, force: true });
const fixture = await readSourceArtifact(join(import.meta.dirname, '..', 'fixtures', 'source'));
const raw = count ? syntheticContent(fixture, Number(count)) : fixture;
const content = await createContentSnapshot(raw, { createdAt: new Date().toISOString() });
try {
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
} finally {
  await closeSearch();
}

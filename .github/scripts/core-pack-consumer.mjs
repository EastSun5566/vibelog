import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildSite,
  closeSearch,
  createContentSnapshot,
  createDirectoryReleaseHost,
  createSourceSnapshot,
  loadBundledDesign,
  publishSite,
  readSourceArtifact,
} from '@vibelog/core';

const posts = [
  {
    id: 'pack-post',
    title: 'Standalone package',
    slug: 'standalone-package',
    date: '2026-01-01T00:00:00Z',
    tags: ['Packages'],
    description: 'Synthetic package summary.',
    content:
      '## Package smoke\n\nSearchable package content.\n\nInline $E=mc^2$.\n\n$$\nE=mc^2\n$$\n\n```math\nE=mc^2\n```\n\nInvalid $\\broken{$.\n\n$\\href{javascript:alert(1)}{probe}$\n\n$\\includegraphics{https://example.com/probe.png}$\n\n[link](javascript:alert(1))',
  },
];
const siteUrl = 'https://package.example.com';
const sourceDir = join(process.cwd(), 'source');
await createSourceSnapshot(sourceDir, {
  posts,
  author: { name: 'Package Writer', bio: 'A synthetic blog.' },
  site: { title: 'Package blog', language: 'en' },
});
const content = await createContentSnapshot(await readSourceArtifact(sourceDir));
const design = await loadBundledDesign();
const outDir = join(process.cwd(), 'site');
try {
  // The default renderer: the design's templates run in sandboxed render processes.
  const built = await buildSite({ content, design, siteUrl, outputDir: outDir });
  assert.deepEqual(
    built.warnings.filter((warning) => warning.severity === 'error'),
    [],
  );
  for (const path of [
    'index.html',
    'blog/index.html',
    'blog/standalone-package/index.html',
    'blog/standalone-package/index.md',
    'search/index.html',
    'tags/packages/index.html',
    '404.html',
    'rss.xml',
    'sitemap-index.xml',
    'sitemap-0.xml',
    'llms.txt',
    'robots.txt',
    'pagefind/pagefind.js',
  ]) {
    assert((await readFile(join(outDir, path))).length > 0, `Missing or empty ${path}`);
  }
  assert((await readdir(join(outDir, 'pagefind'))).some((name) => name.startsWith('pagefind-entry')));
  const article = await readFile(join(outDir, 'blog/standalone-package/index.html'), 'utf8');
  assert(article.includes('<math'));
  assert(article.includes('katex-error'));
  assert(!article.includes('href="javascript:'));
  assert(!article.includes('src="https://example.com/probe.png"'));
  assert((await readFile(join(outDir, 'llms.txt'), 'utf8')).includes(`${siteUrl}/blog/standalone-package/index.md`));
  assert((await readFile(join(outDir, 'rss.xml'), 'utf8')).includes('Standalone package'));

  // A release: built, validated as a whole, stored, recorded and made live.
  const host = createDirectoryReleaseHost(join(process.cwd(), 'releases'));
  const published = await publishSite({
    blogId: 'package',
    content,
    contentSnapshotId: content.id,
    design,
    designRevisionId: 'bundled-default',
    siteUrl,
    store: host.store,
    registry: host.registry,
  });
  assert.equal(await host.registry.live('package'), published.release.id);
  assert(published.release.files > 10);
} finally {
  await closeSearch();
}
console.log('Standalone import, content snapshot, sandboxed build and release passed.');

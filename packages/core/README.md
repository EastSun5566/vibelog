# @vibelog/core

The engine behind [VibeLog](https://github.com/EastSun5566/vibelog): it imports a writer's
HackMD notes, turns them into a content snapshot, renders them with a design made of Liquid
templates and CSS, and publishes a validated static site. The hosted app's Studio, design agent
and publisher all run on it.

For agent onboarding to hosted VibeLog, use **`@vibelog/cli`**, not core.

Node.js **26 or later** is required.

```sh
npm install @vibelog/core
```

1.0 replaces the 0.x API (Astro builder and Presentation IR v2) entirely; nothing from 0.x is
kept. Stay on `@vibelog/core@0.11.2` (the last 0.x, on the `beta` tag) if you depend on it.

## Build a static blog

Save as `build.mjs` and run `node build.mjs`. It uses inline content, needs no API key and does
not call an AI provider:

```js
import {
  buildSite,
  closeSearch,
  createContentSnapshot,
  createSourceSnapshot,
  loadBundledDesign,
  readSourceArtifact,
} from '@vibelog/core';

// A source snapshot freezes what a content source returned (HackMdSource does this for HackMD).
await createSourceSnapshot('source', {
  posts: [
    {
      id: 'hello',
      title: 'Hello',
      slug: 'hello',
      date: '2026-01-01T00:00:00Z',
      tags: ['Notes'],
      content: '## Hello\n\nInline math $E=mc^2$ and `code`.',
    },
  ],
  author: { name: 'Writer', bio: 'Notes.' },
  site: { title: 'My blog', language: 'en' },
});

// The content snapshot is the formatted content (HTML, text, headings, tags), identified by hash.
const content = await createContentSnapshot(await readSourceArtifact('source'));
try {
  const result = await buildSite({
    content,
    design: await loadBundledDesign(),
    siteUrl: 'https://blog.example.com',
    outputDir: 'site',
  });
  console.log(`${result.pages} pages, ${result.files.length} files`);
} finally {
  await closeSearch();
}
```

The site has every post, tag, archive and search page, RSS, sitemaps, `llms.txt`, a Markdown
copy of every post and a Pagefind search index.

## What it contains

| Area                    | Entry points                                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Content source          | `HackMdSource`, `createSourceSnapshot`, `readSourceArtifact`                                                            |
| Content                 | `createContentSnapshot` (Markdown with HackMD syntax, Shiki, KaTeX as MathML), content storage                          |
| Designs                 | `loadBundledDesign`, design workspaces and revisions, change transactions                                               |
| Rendering               | `createRenderer`: designs run in a pool of render processes with Node's permission model                                |
| Publishing              | `buildSite`, `publishSite` (validate the whole release, upload, record, compare-and-swap activation), `rollbackRelease` |
| Preview                 | `createPreviewService`: editing sessions and capability URLs for a separate preview origin                              |
| Design agent            | `createGenerationService`, `createAgentModel`, agent tools and budgets                                                  |
| `@vibelog/core/testing` | Synthetic content for tests and benchmarks                                                                              |

Storage, release registries and preview sessions are ports: the package ships memory and
directory adapters, and the hosted app provides Postgres and S3 ones.

## Security

Designs are untrusted input. Templates are restricted Liquid, CSS and HTML are validated, and
render processes can read only their own code. These are defenses, not a guarantee; see the
repository's `docs/v3/security.md` for what is and is not covered.

KaTeX 0.18.2 is bundled into `dist/content/math-plugins.js` with its licenses in
`dist/THIRD_PARTY_NOTICES.txt`, so installs never resolve an older KaTeX.

## License

MIT

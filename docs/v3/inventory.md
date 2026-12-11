# V3 inventory: what exists today

Taken before the V3 rewrite (Phase 0). It lists what V3 must keep, what it can reuse and what
it replaces. Paths are relative to the repository root.

Since `@vibelog/core` 1.0 the engine is `packages/core` and the Astro core is deleted. The
"Modules V3 reuses" table gives where each module lives now; the rest describes V2 as it was.

## Public URL contract (must not change)

Every published blog serves these paths today (V2, Astro). V3's route manifest
(`packages/core/src/routes/manifest.ts`) and publisher keep them byte-compatible where tests
can check it (`packages/core/tests/publish.test.ts`).

| Path | Content | Notes |
| --- | --- | --- |
| `/` | Home: newest 10 posts | |
| `/blog/`, `/blog/<n>/` | Archive, 10 posts per page | page 1 has no number |
| `/blog/<slug>/` | Post | |
| `/blog/<slug>/index.md` | Markdown export | header, then the trimmed note body |
| `/tags/` | Tag index | |
| `/tags/<slug>/` | Posts with a tag | not paginated; slugs may be non-ASCII (`/tags/數學/`) |
| `/search/` | Pagefind search | `noindex`, not in the sitemap |
| `/rss.xml` | RSS 2.0 | same bytes as `@astrojs/rss` |
| `/sitemap-index.xml`, `/sitemap-0.xml` | Sitemaps | not `/sitemap.xml` |
| `/robots.txt`, `/llms.txt` | | |
| `/404.html` | Not found | |

## Serving and deployment (format-agnostic, kept)

- Releases are immutable static artifacts in S3. `packages/app/src/artifact-serving.ts`
  (`findArtifactObject`) and `packages/edge/src/index.ts` only map a path to an object, so a V3
  release needs no new serving code, and V2 releases keep serving after V3 ships.
- Rollback switches `publishedReleases.active`; it does not care which engine built a release.
- Builds run in the worker service (Cloud Tasks); the web service answers HTTP. Postgres is
  Neon (pooled connections), so no `LISTEN/NOTIFY`.

## Modules V3 reuses

| Module | Where | Use in V3 |
| --- | --- | --- |
| HackMD source and claim | `packages/core/src/source/hackmd.ts` | unchanged content import |
| `sanitizeMarkdown` | `packages/core/src/content/sanitize.ts` | unchanged |
| Markdown plugins and Shiki config | `packages/core/src/content/plugins.ts` | shared by V2 and V3 while both ran, so both rendered the same HTML |
| HackMD compatibility, math plugins | `packages/core/src/content/hackmd-syntax.ts`, `content/math-plugins.ts` | through the shared pipeline |
| Source artifact (`source.json` + `content/**/*.md`) | `createSourceSnapshot` in `packages/core/src/source/snapshot.ts` | V3's input format (`readSourceArtifact`) |
| Frontmatter parser | `packages/core/src/source/frontmatter.ts` | reading the source artifact |
| AI providers (pi-ai, streaming tool calls) | `packages/core/src/agent/providers.ts` | base for the Phase 5 agent loop |
| Artifact store, operations/outbox queue, auth | `packages/app` | unchanged |

## Math and diagrams today

- **LaTeX**: `remark-math` 6.0.0 finds `$…$` and `$$…$$`. `rehype-katex` 7.0.1, with KaTeX 0.18.2
  bundled by `packages/core/scripts/build-math.mjs`, renders them at build time as **MathML**
  (`output: 'mathml'`, `trust: false`, errors shown inline). Readers need no KaTeX JavaScript,
  CSS or fonts; browsers draw MathML natively.
- **Mermaid**: drawn at build time as inline SVG by pele (through rehype-pele), with no browser
  and no client script (ADR-029). A block pele cannot draw is shown as highlighted source code,
  as with any other language.

## What V3 replaces

| V2 | V3 |
| --- | --- |
| Presentation IR V2 (`DEFAULT_DESIGN_V2`) and the Astro template of the old core | design workspace: Liquid templates, HTML, CSS (`packages/core/src/design`) |
| Astro build per draft and publish | one renderer for preview and publishing (`createRenderer().renderPage`) and a static publisher (`buildSite`) |
| Pagefind indexing rendered HTML (`data-pagefind-body`) | Pagefind custom records from the content snapshot |
| `externalizeShikiStyles` (regex over HTML) | hashed syntax classes added on the HTML tree (`rehypeSyntaxClasses`) |

## Dependencies added in `packages/core`

All MIT:
- `liquidjs` 10.31.0, `parse5` 8.1.1, `css-tree` 3.2.1, `zod` 4.6.6, `pagefind` 1.5.2 (same
  version as core).
- The Markdown pipeline, at the versions Astro used for V2: `unified`, `remark-parse`,
  `remark-gfm`, `remark-smartypants`, `remark-rehype`, `rehype-raw`, `rehype-stringify`,
  `shiki` 4.6.0, `github-slugger`, `hast-util-to-text`.
- Dev: `tsx`, `@playwright/test` (root version).

Planned later: `axe-core` (MPL-2.0) for Phase 6 accessibility checks. MPL-2.0 is file-level
copyleft: using it unmodified as a dependency is fine; modified copies of its files would have to
stay MPL-2.0.

## Known product impacts (from the spec review)

- Drafts made with Presentation IR V2 are not migrated (spec decision): after V3 ships, existing
  drafts start from the default V3 design. Live sites do not change until the owner publishes.
- CLI 0.6.0 and `/api/agent/v1` speak the V2 design contract. V3 needs `/api/agent/v2` and a CLI
  major version (Phase 7).

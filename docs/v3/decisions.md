# V3 architecture decisions

Decisions taken in Phase 0, each with the alternatives considered. Later phases append here.

## ADR-001: V3 lives in a new private package, `packages/engine`

- **Decision**: All V3 rendering code is in `@vibelog/engine` (private, ESM, no DB, HTTP or Astro).
  V2 stays untouched in `packages/core` until Phase 7 removes it.
  Dependency direction: `content → shared`, `design → shared`, `renderer → content + design`,
  `publisher → renderer + content`.
- **Why**: V2 keeps serving and building while V3 grows. The engine is testable without
  infrastructure, and Phase 7 can delete V2 as a package rather than untangle it file by file.
- **Rejected**: a `core/src/v3` folder (shares Astro dependencies and build, blurs the deletion
  line); a separate repository (duplicates CI, release and shared code).

## ADR-002: Markdown through our own unified pipeline, plugin list shared with V2

- **Decision**: V3 converts Markdown with unified, remark and rehype assembled in
  `packages/engine/src/content/markdown.ts`. It uses the same plugins, in the same order, as
  Astro's `createMarkdownProcessor`:
  - `remark-parse`, GFM, smartypants, then the shared remark plugins (HackMD compatibility,
    directives, math, gemoji, definition lists)
  - Shiki dual themes with the shared code-metadata transformer
  - the shared rehype plugins (KaTeX as MathML)
  - GitHub-slugger heading ids, raw HTML, stringify

  The plugin list and Shiki options live in `packages/core/src/markdown/pipeline.ts`, which the
  V2 Astro build and V3 both import.
- **Why**: V3 needs no Astro package at run time. Phase 0 first used `@astrojs/markdown-remark`
  as a library, but that is a thin wrapper with hidden behaviour, for example the environment
  variable `ASTRO_PERFORMANCE_BENCHMARK`, which silently skips GFM and highlighting. Owning the
  ~100 lines makes every step visible.
- **Parity**: the golden test (`packages/engine/tests/content.test.ts`) compares all six fixture
  articles and the syntax CSS with the V2 Astro build. The only intended difference: code blocks
  carry `vibe-code` instead of `astro-code`. It was renamed before any V3 design depends on it.
- **Rejected**:
  - A different parser such as markdown-it or marked. HackMD compatibility, directives,
    definition lists and math are remark/rehype plugins today; another parser means rewriting
    them and changing how existing posts render.
  - Keeping `@astrojs/markdown-remark`: see Why.
- **Cost**: moving the plugin list changes the bytes of V2's bundled renderer, so V2's renderer
  fingerprint changes once and cached V2 renders are rebuilt once after deploy.

## ADR-003: Syntax colors as hashed classes, added on the HTML tree

- **Decision**: Shiki's inline `style` on tokens becomes `class="syntax-style-<sha256 12>"`, with
  one shared `assets/syntax.css`. A rehype plugin does this on the tree.
- **Why**: designs and the final-document check can forbid inline styles from content; the CSS is
  shared and cacheable; it matches V2's output. The spec forbids regex over HTML.
- **Rejected**: keeping V2's regex `externalizeShikiStyles`.

## ADR-004: Restricted LiquidJS

- **Decision**: LiquidJS 10.31 with in-memory templates only and these settings:
  - `strictVariables` with `lenientIf`, `ownPropertyOnly`, `outputEscape: 'escape'`, UTC dates
  - parse, render and memory limits
  - a tag allowlist (`assign capture case comment # for break continue cycle if unless render`)
  - a filter allowlist of pure filters
  - `render` replaced by a subclass that accepts only literal paths inside the workspace, with
    cycle and depth (16) checks

  Partials get no parent scope, so `site`, `author`, `nav`, `route`, `tags` and `text` are
  globals. Every context key is always present (null when absent).
- **Why**: `raw` would bypass auto-escaping. `include`/`layout` share scope or read the file
  system. Dynamic partial paths cannot be checked before rendering. Strict variables catch AI
  typos as diagnostics instead of blank output.
- **Limits are cooperative**: LiquidJS checks its limits between steps. A hard stop needs a worker
  that can be terminated (Phase 2, ADR-010).
- **Rejected**: Nunjucks or Handlebars (weaker sandboxing story; Handlebars helpers are code);
  JSX or Astro components (code execution).

## ADR-005: Design markup is allowlisted HTML; trusted parts are inserted after checking

- **Decision**: rendered template output is parsed with parse5 and checked against an element and
  attribute allowlist:
  - no script, style, iframe, form, SVG/MathML or `on*` attributes
  - no `data-pagefind*` or `data-vibe*` attributes
  - links only to site paths, `#`, `https:` and `mailto:`
  - no resources loaded from another origin
  - `style` attributes checked by the CSS policy

  Platform components appear as empty `<vibe-*>` placeholders and are swapped on the parse tree
  for trusted nodes, so the article HTML is never re-checked as design markup. The page must
  re-parse to the same tree (a stability check). The final document is checked again: only
  platform scripts and stylesheets, no `on*`, safe URLs.
- **Why**: the template engine escapes values, but the template text itself is AI-written. Only
  the parsed tree tells what a browser will do. Stability stops nesting tricks
  (`<p><div>`, `<table>` foster parenting).
- **Rejected**: DOMPurify-style sanitizing (silently changes the design instead of reporting it);
  regex checks.

## ADR-006: CSS policy is an allowlist

- **Decision**: css-tree parses each stylesheet. At-rules (`media supports container layer
  keyframes property scope starting-style`) and functions (math such as `calc var clamp min max`,
  colors such as `rgb hsl oklch color-mix light-dark`, the `*-gradient` family,
  `repeat minmax fit-content`) are allowlisted; see `packages/engine/src/security/css.ts`. Any `url()` or `Url` node is
  rejected, `Raw` values (custom properties) are tokenized and checked, and names are decoded
  before matching, so escapes do not hide `url`. The output is css-tree's canonical
  serialization. Fonts are system stacks.
- **Why**: a deny-list misses new functions (`image-set`, `src()`, escaped names). Loading
  anything from CSS would let a design track readers.
- **Rejected**: deny-listing `url(` and `@import` by text.

## ADR-007: One renderer for preview and production

- **Decision**: `renderPage({ content, design, route, siteUrl, mode, basePath })` is the only way
  to make a page. Preview differs only by `<meta name="robots" content="noindex, nofollow">` and a
  `basePath` prefix on site paths (`href`, `src`, Pagefind's `base-url`). A test renders every
  route in both modes and compares the normalized documents.
- **Why**: the spec's core promise is that what the user previews is what gets published.

## ADR-008: Search index from the content snapshot

- **Decision**: Pagefind's Node API `addCustomRecord` indexes title and article text from the
  content snapshot, with tag filters and a date sort. The index identity is
  `sha256(content.id, site origin, record version)` and excludes the design, so a design change
  never rebuilds search. Builds are serialized (one Pagefind service per process).
- **Why**: a design cannot hide, duplicate or poison what search finds. The index can be cached
  across design revisions.
- **Language**: records use the site language (`zh-Hant`). Pagefind's UI would pick Simplified
  Chinese strings for `zh-Hant`, so the search component sets
  `<pagefind-config lang="zh-TW">` (script subtag mapped to the region Pagefind ships).
- **Rejected**: indexing rendered HTML (`data-pagefind-body`), V2's way.

## ADR-009: Previews in an opaque-origin iframe with capability URLs and CORS

- **Decision**: the Studio shows previews in `<iframe sandbox="allow-scripts">` without
  `allow-same-origin`, from a separate preview host. Authorization is a short-lived capability
  URL bound to the session (`/s/<token>/…`), because an opaque origin sends no cookies. The
  preview host must answer with `Access-Control-Allow-Origin: *`.
- **Why CORS**: verified in Phase 0 (`scripts/browser-smoke.ts`). From an opaque origin, module
  scripts and Pagefind's fetches are cross-origin requests, even to the host that served the
  page. Without the header, the search UI never loads; with it, search works. `*` without
  credentials exposes nothing beyond what the capability URL already grants.

## ADR-010: Untrusted template work runs in a worker pool (planned, Phase 2)

- **Decision**: Liquid rendering moves to a `worker_threads` pool with `resourceLimits` and a
  wall-clock timeout that terminates the worker. The worker gets the template context without
  article HTML; trusted components are inserted on the main thread.
- **Why**: LiquidJS limits are cooperative (ADR-004). A forked process per render would cost more
  than the p95 < 100 ms preview target allows.
- **Status**: not built in Phase 0. Phase 0 renders run in the main thread; benchmarks say so.

## ADR-011: Engine scripts are TypeScript run with `tsx`

- **Decision**: `packages/engine/scripts/*.ts` are part of the engine's `tsconfig.json`, run with
  `tsx`, and import `../src/*.js`.
- **Why**: type-aware lint covers them, and they need no build step. This is the same idea as
  `packages/app/scripts/*.ts`.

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
- **Limits are cooperative**: LiquidJS checks its limits between steps. The hard stop is the
  render process, which is killed when it overruns (ADR-010).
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

- **Decision**: `createRenderer().renderPage({ content, design, route, siteUrl, mode, basePath })` is the only way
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

## ADR-010: Untrusted design work runs in a pool of sandboxed render processes

- **Decision**:
  - Everything that parses or runs a design's templates or CSS is a job
    (`src/renderer/design-jobs.ts`).
  - Jobs run in long-lived child processes (`src/renderer/process-pool.ts`), two by default.
  - Each job has a wall-clock limit (2 s by default). A process that overruns, runs out of
    memory or crashes is killed (`SIGKILL`) and replaced; its job fails with `render.timeout`,
    `render.out-of-memory` or `render.crashed`. Other jobs carry on.
  - The queue is bounded (256). Beyond it, jobs fail at once with `render.busy`.
  - Each process starts with these limits:
    - `--max-old-space-size` (128 MiB by default);
    - `--disallow-code-generation-from-strings`;
    - an empty environment;
    - Node's permission model (`--permission`), with read access only to the engine package and
      the installed dependencies. It cannot write files, open network connections, start
      processes or workers, or load native addons.
  - Article HTML never enters the process. Trusted components and the final checks run in the
    parent, on the process's output.
  - `createRenderer({ isolation: 'inline' })` skips the processes, for tests and benchmarks
    only.
- **Why processes, not `worker_threads`** (the Phase 0 plan): measured on Node 26.12.1:
  - `resourceLimits.maxOldGenerationSizeMb` is not enforced on worker threads. With a limit of
    32 MiB, a worker's heap grew to 4.9 GB, and `v8.getHeapStatistics().heap_size_limit` inside
    the worker reported about 8,200 MB.
  - `--max-old-space-size` cannot be passed to a worker (`ERR_WORKER_INVALID_EXEC_ARGV`).
  - A memory limit is therefore only reliable per process. A process also gets the permission
    model and its own address space.
  - The processes are reused, so startup (about 0.2 s) is paid once, not per render. The
    per-render cost of the round trip is in `docs/benchmarks.md`.
- **What the sandbox is, and is not**:
  - The untrusted input is Liquid, which LiquidJS interprets; designs never run JavaScript
    (ADR-004).
  - The process limits are a second layer, for a LiquidJS bug that lets a template reach
    JavaScript. Node documents its permission model as a "seat belt" with no guarantees against
    malicious code.
  - Before user-written designs reach production, the render processes should also get an OS
    boundary (a separate container or service without credentials or network), as the
    inspection service will in Phase 6.
- **Source mode**:
  - Tests and scripts run the TypeScript sources. The render process then uses Node's own type
    stripping and a small resolve hook (`src/renderer/source-hooks.mjs`).
  - `tsx` cannot be used: under `--permission` it fails while probing the file system.
- **Tests**: `tests/isolation.test.ts`. It covers a stuck job being killed, the heap limit, the
  queue bound, a sandbox check where every capability above is refused, and a pool that does not
  keep its parent alive.

## ADR-011: Engine scripts are TypeScript run with `tsx`

- **Decision**: `packages/engine/scripts/*.ts` are part of the engine's `tsconfig.json`, run with
  `tsx`, and import `../src/*.js`.
- **Why**: type-aware lint covers them, and they need no build step. This is the same idea as
  `packages/app/scripts/*.ts`.

## ADR-012: Caches are per renderer and keyed by everything that changes output

- **Decision**: `createRenderer()` owns every cache; nothing is global.
  - Checked designs, by workspace hash (32 entries).
  - Route manifests, by content snapshot id (8 entries).
  - Finished pages, by `sha256` of renderer version, content snapshot id, design hash, route,
    mode, preview path and site URL. Up to 64 MiB of HTML.
  - Inside each render process, parsed templates, by workspace hash (16 entries).
  - Failures caused by the limits (`render.*`) are never cached. A design error is cached like
    a result, because the same files give the same error.
- **Why**: the spec asks for caching of parsed templates, validated CSS, route manifests and
  rendered HTML, with no global mutable design state. The content snapshot itself is cached
  where it is stored (Phase 1).
- **Diagnostics**:
  - Template, CSS and markup problems name the workspace file and, where known, the line and
    column. Markup problems quote the offending tag. Render failures name the route.
  - Errors inside a partial point at the partial. LiquidJS has no file names for in-memory
    templates, so the failing token's source text identifies the file.

## ADR-013: Every page carries the platform's Content-Security-Policy

- **Decision**: the head starts with a `<meta http-equiv="Content-Security-Policy">`
  (`CONTENT_SECURITY_POLICY` in `src/renderer/head.ts`):

  ```
  default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self';
  style-src-attr 'unsafe-inline'; img-src 'self' https: data:; font-src 'self';
  connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none';
  upgrade-insecure-requests
  ```

  The final document check (`src/security/document.ts`) requires exactly one policy, with this
  value. It rejects any other `http-equiv`, such as `refresh`.
- **Why**: the validators already keep designs to site-relative URLs and the platform's scripts.
  The policy is the browser's second line for anything they miss, in the platform or in post
  content:
  - inline scripts never run;
  - nothing loads from another host except HTTPS images that posts link to;
  - no frames, plugins or forms.
- **Why each exception**:
  - `'wasm-unsafe-eval'`: Pagefind compiles WebAssembly.
  - `style-src-attr 'unsafe-inline'`: designs may use `style` attributes after the CSS validator
    checks them, and Pagefind's UI sets some.
  - `img-src https:`: posts link to external images, as in V2.
  - `img-src data:`: Pagefind's stylesheet uses a `data:` icon. Designs and posts cannot add
    `data:` images.
- **Why a `<meta>`**: a release stays a set of static files that any host serves correctly.
  `frame-ancestors` and reporting need headers; they can be added at the edge later.
- **Verified**: `scripts/browser-smoke.ts` checks that search works with the policy, including
  in the sandboxed preview iframe (ADR-009). It also checks that an injected inline script does
  not run and that a request to another host is refused.

## ADR-014: Design edits are transactions over a sequence-numbered workspace

- **Decision**: a design is changed only through `applyTransaction`
  (`packages/engine/src/workspace/transaction.ts`). It takes the spec's `ApplyChangesInput`:
  an expected sequence and a list of `write`, `replace` and `delete` changes. The steps:
  1. the expected sequence must equal the current one;
  2. the changes apply, in order, to a copy;
  3. paths, limits and the manifest are checked;
  4. templates and CSS are checked, including every referenced file;
  5. one route of each kind is rendered, which also checks the structural rules (one
     `vibe-outlet`, one `vibe-post-content` on posts, the final document checks).

  The transaction then returns the new state with the next sequence, or diagnostics and the
  unchanged last good state.
- **Conflicts**: the result says `conflict: true` when the changes were written against
  something that is no longer there: another sequence, a missing file, or `replace` text found
  zero or several times (overlapping matches count). The writer should read again and retry.
  Other failures are design errors to fix.
- **Why**: the spec asks for all-or-nothing edits, with HTML and CSS changing together, so a
  preview never shows a half-applied step. Rendering every route kind catches errors that only
  one template has; the 404 page is the usual example.
- **Literal replacement**: `newText` is spliced in. It does not go through `String.replace`, so
  `$&` and similar patterns stay as written.

## ADR-015: Design revisions are immutable rows over content-addressed workspaces

- **Decision**:
  - The engine defines `DesignRevision`: id, blog, parent, workspace hash, `ENGINE_VERSION`,
    source and prompt. It also defines a `DesignStore` port, with no update or delete, and an
    in-memory store with the same rules.
  - In the database (`packages/app/src/drizzle/0008_v3_content_and_design.sql`):
    - `design_workspaces`: files by hash, at most 512 KiB.
    - `design_revisions_v3`.
    - `content_snapshots`.
    - `blog_v3_state`: the blog's current snapshot and draft revision.
    - Three nullable columns on `published_releases`: engine version, snapshot and revision.
- **Rules the database enforces**:
  - Composite foreign keys on `(blog_id, id)`. A revision's parent, the blog's pointers and a
    release's snapshot and revision must all belong to the same blog.
  - A check makes a release name all three V3 references or none.
  - Deleting a blog removes all of its V3 rows.
- **Why a separate `blog_v3_state` table**: `blogs` and its V2 columns stay untouched. Also,
  pointers on `blogs` would make `blogs` and `content_snapshots` reference each other.
- **Migration safety**: everything is additive. The only change to an existing constraint is
  widening `artifacts_kind_check` to allow `content`. The new `published_releases` constraints
  hold for every existing row, whose new columns are all null. The migration was applied and
  tested only on a local, throwaway PostgreSQL 16, never on production.
- **Deferred to Phase 7**: the Postgres `DesignStore` and the S3 `ObjectStore` adapters. They
  need `@vibelog/app` to depend on and build `@vibelog/engine`, which changes the app's build
  and image; that belongs with the application integration.
- **Not enforced in the database**: immutability. No trigger stops an `UPDATE`; the engine's
  port and the repository code offer no update. Add a trigger if a second writer ever appears.

## ADR-016: Content snapshots are stored as a manifest plus hashed post bodies

- **Decision** (`packages/engine/src/content/storage.ts`):
  - A snapshot is written through an `ObjectStore` port: one object per post body (Markdown,
    HTML, text), named by the hash of its JSON, then `snapshot.json`, written last.
  - Reading checks each body against its name and the whole snapshot against its id. A damaged
    or altered store is therefore an error, never trusted HTML.
  - `readContentManifest` reads everything except post bodies, for route manifests, archives
    and the design agent's content profile.
- **Incremental import**: `createContentSnapshot(raw, { cache })` keeps each post's Markdown
  result (HTML, headings and the syntax classes it uses) under
  `sha256(MARKDOWN_PIPELINE_VERSION + markdown)`. A re-import only processes changed posts.
  The snapshot is identical with or without the cache, syntax CSS included (tested).
- **`MARKDOWN_PIPELINE_VERSION` is bumped by hand** when a plugin, its options, Shiki or KaTeX
  change. A forgotten bump serves stale HTML for unchanged posts until the cache is cleared. A
  version derived from the lockfile can replace it if that becomes a problem.
- **Why**: Markdown processing is the slowest step. The cache holds trusted HTML, so it must
  live where designs and users cannot write.

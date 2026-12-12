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

## ADR-017: A release is validated as a whole before anything is uploaded

- **Decision** (`packages/engine/src/publisher/release.ts`, `css-visibility.ts`):
  - `scanRelease` lists the built directory with `lstat`: every regular file with its size,
    SHA-256 and content type (the same types as the app's S3 store). Symlinks, devices and
    sockets are errors, so a release cannot point outside itself.
  - `validateRelease` checks the release against what the content and routes require:
    - every route, feed, sitemap, Markdown export and platform asset is present, and no other
      file is, apart from `pagefind/`;
    - every HTML file passes the final document check (ADR-013) again, as read from disk;
    - every post page has exactly one `vibe-post-content`;
    - site-relative links and assets resolve to release files (`/x/` → `x/index.html`, decoded,
      query and fragment removed). A broken link outside an article is an error: it comes from
      the design. Inside an article it is one warning, because it is the writer's content (the
      fixture's `/blog/other/` is an example);
    - the design CSS does not hide the article or the search box;
    - size limits: 100,000 files, 32 MiB per file, 2 GiB in all.
  - Every failure is a diagnostic with a code, a release path and, for CSS, line and column.
- **CSS hiding check is static and deliberately narrow.** It takes the element chain from
  `<html>` to the first article (and to the search box) and reports rules whose selector
  certainly matches an element of that chain and that declare `display: none`,
  `visibility: hidden|collapse`, `content-visibility: hidden`, `opacity: 0`, `font-size: 0` or
  `transform: scale(0)`. It understands type, class, id and `:root` selectors with descendant
  and child combinators. Anything else (attributes, pseudo-classes, siblings) is skipped, never
  guessed. It ignores the cascade, so an overridden rule is still reported; `@media print` rules
  are not. Phase 6's browser inspection is the real check; this one costs nothing and catches the
  plain mistakes.
- **Why before upload**: a failed validation then leaves no files and no records to clean up.
  The manifest's hashes are checked again while uploading (ADR-018), so what was validated is
  what is uploaded.

## ADR-018: Publishing is build → validate → upload → record → compare-and-swap activate

- **Decision** (`packages/engine/src/publisher/publish.ts`):
  - `publishSite` runs the steps in order, each only if the previous succeeded. A failure at any
    step leaves the live site as it was. `PublishError.failure` says which kind of failure it
    was: `invalid`, `storage`, `conflict` or `not-found`.
  - Two ports: `ReleaseStore` (`put` a file, `discard` a release) and `ReleaseRegistry`
    (`record`, `get`, `live`, `activate(blog, release, expectedLiveId)`). Both have memory
    adapters, and `createDirectoryReleaseHost` implements both on a local disk.
  - **Upload** reads each file, compares its hash with the validated manifest and stops starting
    new uploads at the first failure. Uploads already running are allowed to finish before the
    partial release is discarded. A test found the first version discarding while other uploads
    were still writing.
  - **Recording failure keeps the files.** The record may have been committed even though the
    call failed (for example, a connection lost after commit). A record whose files were
    deleted would be a rollback target that serves nothing. Unrecorded uploads are garbage for a
    later cleanup.
  - **Activation is a compare-and-swap** on the live release id. By default the expected id is
    whatever was live when publishing started. When two publishes race, exactly one wins (tested
    in memory and in Postgres). The other gets `conflict`; its release stays recorded and can
    still be activated deliberately.
  - **Rollback** (`rollbackRelease`) is the same compare-and-swap to an earlier release of the
    same blog, with nothing rebuilt.
- **Directory host**:
  - Layout: `<root>/<blog>/releases/<id>/`, `records/<id>.json` (written once, `wx`), and
    `current`, a symlink replaced by `rename(2)`. A static server following `current` sees the
    old release or the new one, never a mix.
  - The compare-and-swap is serialized within one process only.
  - The browser smoke test passes when served from `current/`.
- **Not done here**: wiring `publishSite` into the app's publish operation, with an S3
  `ReleaseStore` and a Postgres `ReleaseRegistry`, is Phase 7, together with the other
  adapters (ADR-015). The ports already line up with existing code:
  - `put` → `ArtifactStore.putObject`;
  - `discard` → `ArtifactStore.deleteArtifact`;
  - `record` → `AppDatabase.recordV3Release`;
  - `activate` → `AppDatabase.activateReleaseIfLive` (ADR-019).

## ADR-019: V3 releases share `published_releases` with V2 releases

- **Status**: amended (2026-12-12). The app no longer serves, lists or restores rows from before
  V3 (no engine version or no snapshot); the next publish replaces a live one. The rows stay in
  the table until a migration removes them.
- **Decision** (migration `0009_v3_releases`):
  - `theme_revision_id` becomes nullable, and a `manifest_hash` column is added.
  - The check constraint is replaced. A V2 row has a theme and no V3 column. A V3 row has an
    engine version, content snapshot, design revision and a 64-hex manifest hash, and no theme.
  - Existing rows are all V2 rows that satisfy the new check.
- **Serving and rollback are unchanged.** A V3 release is a static artifact like a V2 one, and
  the one-active-release index, `activateExistingRelease` and the edge server work for both
  (tested).
- **`activateReleaseIfLive`** is the database compare-and-swap. It locks the blog row
  (`SELECT … FOR UPDATE`) and then compares the active release, so it also serializes the first
  publish, when there is no release row to lock. Six concurrent activations of one blog: exactly
  one wins (tested).
- **`recordV3Release`** inserts the row inactive, only for a ready `release` artifact of the same
  blog. The composite foreign keys (ADR-015) keep its snapshot and revision in the same blog.
- **V2 code** treats a release without a theme as "theme changed" and shows "Published design"
  in the history. No V2 behavior changes while no V3 release exists.
- **Operations**: adding the check validates existing rows under a short exclusive lock. With
  the current table size that is negligible. For a large table, `NOT VALID` plus `VALIDATE`
  would be the alternative.

## ADR-020: The Studio and the preview are two apps on two origins

- **Decision**: a new private package, `@vibelog/studio`, holds two Hono apps:
  - `createStudioApp` serves the Studio page, its client bundle and a JSON API over the
    engine's preview service (`createPreviewService`, `packages/engine/src/preview/`).
  - `createPreviewApp` serves only capability URLs, `/s/<token>/<sequence>/<site path>`.
  - The application mounts them on two hosts in Phase 7. Until then
    `packages/studio/scripts/host.ts` runs both locally, on different hostnames and ports, with
    in-memory stores.
- **Preview origin** (extends ADR-009). Every response:
  - repeats the page CSP as a header, adding `frame-ancestors <studio>` and `sandbox allow-scripts`.
    A preview is an opaque origin even when opened directly, and only the Studio can frame it.
  - sends `Referrer-Policy: no-referrer`, so the token does not leak to other hosts;
  - sends `Access-Control-Allow-Origin: *` without credentials;
  - sets and reads no cookies;
  - sends `Cache-Control: no-store`, except for hashed theme CSS and Pagefind files.
- **Capability token**: 32 random bytes, base64url. Only its SHA-256 is stored, with the session.
  It expires with the session (2 hours by default). The sequence in the URL picks one of the last
  few workspace states. An older one answers 410, so a stale frame can never show a design newer
  than its URL.
- **On-demand rendering**: the service renders only the requested route, with the session's
  current workspace and the snapshot pinned when the session opened. Pages, compiled designs and
  routes are cached by the renderer (ADR-012). A Pagefind index is built per content snapshot,
  lazily, with a small LRU. Nothing is built for the whole site.
- **Preview runtime**: in preview mode with a base path, the renderer adds one platform script,
  `/__vibe/preview.js`. It is the only difference from production besides `noindex` and the path
  prefix (tested). The runtime:
  - posts `vibe:page {path, title, sequence}` and throttled `vibe:scroll {y}` to the Studio's
    origin;
  - accepts only `vibe:scroll-to {y}` from the parent window with the Studio's origin;
  - cancels clicks on links that leave the preview prefix.

  The Studio accepts a message only if `event.source` is its own frame and the origin is
  `"null"`, and it validates every field (`src/client/protocol.ts`).

- **Studio origin**:
  - CSP: `script-src 'self'`; `frame-src` is the preview origin only; `connect-src 'self'`;
    `frame-ancestors 'none'`.
  - Every write must carry `Origin: <studio>` and a JSON body. This refuses cross-site forms
    and requests from the opaque preview origin.
  - Authentication is a port (`authenticate(request)`); the app supplies its session check in
    Phase 7.
- **Client**: React and CodeMirror 6, bundled by esbuild into one module (`scripts/build-client.ts`),
  the same tooling as the app's browser code (no Vite).
- **Rejected**:
  - Serving previews from the Studio origin with `allow-same-origin`: design output would then
    run with the writer's cookies.
  - A cookie on the preview host: an opaque origin cannot send it.
  - `srcdoc` frames: they would need inline scripts and lose real URLs, relative links and
    Pagefind.

## ADR-021: Edits apply to a session; Save commits a revision; undo walks committed revisions

- **Decision**:
  - **Edits**: the Studio sends edits as workspace transactions (ADR-014), one per pause in
    typing (250 ms), with the session's expected sequence. A transaction that fails validation
    changes nothing. Its diagnostics go to the Diagnostics panel and the editor gutter, and the
    text stays in the editor buffer. A conflict makes the client adopt the newer session and
    send its buffers again.
  - **Save** commits the session's workspace as a new revision whose parent is the session's
    base, then moves the draft pointer with a compare-and-swap. If another session moved the
    draft, Save fails with `draft-changed` and nothing is lost from the session.
  - **Undo** moves the draft pointer to the base revision's parent. **Redo** follows a stack of
    undone revisions kept in the session; Save clears that stack. Both need the session to be
    saved first, or an explicit `discard`, which the Studio asks the writer to confirm.
  - **Restore** saves the chosen revision's workspace as a new revision (history is never
    rewritten). Undo after a restore returns to the revision before it.
  - **Diff** shows the changes from a revision's parent.
- **Why**: typing should not create hundreds of revisions, and the draft must only ever hold
  designs that passed validation and that the writer chose to keep. Undo and redo stay
  meaningful across AI and manual changes, because both commit revisions the same way.
- **Editor undo** (Ctrl+Z inside CodeMirror) is separate: it edits the buffer, which is applied as a
  transaction like any other edit.

## ADR-022: A generation is an agent run on the writer's preview session

- **Decision**:
  - **Where the agent works**: a generation edits the writer's own preview session (ADR-021)
    with the same workspace transactions the source editor sends. Every accepted
    `apply_changes` call is a new session sequence, so the preview shows it at once; a rejected
    call changes nothing and returns its diagnostics to the agent.
  - **Hold**: while a generation runs, the session carries its `generationId`. Manual apply,
    save, discard, undo, redo and restore answer `generation-running`, and the Studio makes the
    editor read-only. One generation per blog may be queued or running (`busy`).
  - **Start**: from the committed design. Unsaved edits need `discard: true`, otherwise
    `unsaved-changes`. The run is pinned to the blog, owner, content snapshot, base revision,
    provider, model, prompt and engine version (spec §18).
  - **Success**: the final workspace (already validated by its transaction) is saved as an
    `ai` revision with the prompt, and the draft pointer moves with a compare-and-swap. A draft
    or content snapshot that changed during the run fails the commit (`draft-changed`,
    `content-changed`) and nothing is overwritten.
  - **Failure, cancellation, exhausted budget, refused commit**: the hold is released and the
    last valid design stays in the preview as unsaved edits (`recoverable: true`). The writer
    keeps it (`accept`: commits it as an `ai` revision) or discards it. The preview session's
    TTL bounds how long it is kept.
  - **Agent**: pi-ai's streaming API through core's provider resolution (`resolveAiModel`,
    `aiRequest`), one model call per turn. Seven domain tools only: `list_files`, `read_file`,
    `get_content_profile`, `get_route_context`, `get_component_catalog`, `apply_changes`,
    `validate`. No shell, filesystem, network, database, git, deploy or publish access. The
    system prompt's design-language guide is generated from the validators' own allowlists, so
    it cannot drift from what is enforced. Workspaces up to 64 KiB are inlined in the first
    message, which saves the agent a read turn.
  - **Budgets** (configurable): 8 model turns, 24 tool calls, 400,000 tokens and a 5-minute
    deadline. Turns, tokens and the deadline are checked before every model call, and the tool
    call budget before every tool call. The deadline also aborts a model request in flight. Inspection and
    screenshot budgets come with browser feedback in Phase 6.
- **Why**: one mutation path for people and the agent means one set of checks, one history and
  one preview protocol. Progress is visible because the agent is told to make a small valid
  change first, not because the run is split into many calls (spec §16).
- **Rejected**:
  - A separate generation workspace merged at the end: a second copy of every transaction rule,
    and the writer would not see the work until the merge.
  - Committing every accepted step as a revision: an aborted run would leave half a redesign as
    the draft.
  - `file.delta`: optional in the spec. Tool arguments stream as partial JSON, which gives no
    reliable file text before the call ends; the activity stream names each file instead.
    Superseded by ADR-030: pi-ai 1.9 parses the partial JSON as it streams.

## ADR-023: Generation events are a numbered log, streamed over SSE

- **Decision**:
  - Every event is appended to the generation's log with the next sequence number (`seq`).
    The log is a port (`GenerationStore`): memory now, database tables in Phase 7.
  - Text deltas are coalesced (120 ms or 400 characters) to keep the log small.
  - The SSE endpoint sends each event with `id: <seq>`. A reconnecting EventSource resumes
    with `Last-Event-ID` (or `?after=`). When older events are gone (`firstSeq` past the
    reader's position), it sends a `reset` event with the generation as it is now; the client
    reloads the session and follows the events that remain.
  - The stream ends after the terminal event. An idle stream sends a keep-alive comment every
    15 seconds. A disconnect does not affect the run.
  - Exactly one terminal state and one terminal event per generation, whichever process writes
    it (the run itself, cancellation, or interrupted-run recovery).
  - Cancellation is its own request: a flag in the store that the run checks before every
    step, and an `AbortController` that ends the model request in the process that runs it.
  - `recoverInterrupted`, called when a process starts, marks unfinished runs that it is not
    running as failed (`interrupted`, recoverable) and releases their sessions. With several
    instances this needs an owner and a heartbeat per run (Phase 7).
  - The client loads the session after `preview.updated` and drops answers older than the
    newest sequence it has seen.
- **Why**: the spec asks for monotonic sequences, resumption, snapshot recovery and one
  terminal state (§16). A log in the store also lets a worker run the generation while the web
  process streams it (Phase 7), without database notifications.
- **Rejected**: WebSockets (two-way traffic is not needed; cancel is a plain request), and
  streaming from the running process's memory (it breaks with more than one instance).

## ADR-024: Browser inspection is a port with a Playwright adapter; every request is answered from the preview

- **Status**: removed (2026-12-12). Production never turned inspection on, and keeping it cost
  a Chromium dependency, a repair loop and their tests. The agent works with `validate` and the
  transaction's diagnostics only.
- **Decision**:
  - The engine defines an `Inspector` port (`inspect(source, input, { signal })`, `close()`) with
    no browser dependency. The Playwright and Chromium adapter lives at the subpath
    `@vibelog/engine/inspection`, so code that does not inspect never loads Playwright.
  - It inspects a `PreviewSource`: the preview session pinned at one workspace sequence, with
    its representative routes and its `serve` function. These are the same responses that the
    writer's preview gets, without HTTP.
  - Network, in layers:
    1. Pages load from `https://inspection.vibelog.invalid/p/…`, a host that cannot resolve. A
       route handler answers every request to that origin from `PreviewSource.serve`, with the
       preview's Content-Security-Policy plus `sandbox allow-scripts`.
    2. Any other request is refused and listed in `blockedRequests`, except images: those are
       answered with a gray placeholder of the same proportions, so content images from other
       hosts do not change the layout and are not fetched. WebSockets are closed.
    3. The browser's proxy points at a closed local port (`127.0.0.1:9`, loopback included), so a
       request that got past the handler would not leave the machine.

    A test counts connections to a local server: zero.

  - Isolation and limits:
    - one browser context per page, closed afterwards;
    - no downloads; reduced motion;
    - at most 2 pages open at once and 12 pages per inspection;
    - 15 s to load a page and a hard limit of 30 s per page.
  - Abort: an abort ends every page of the inspection at once. A page's work races the abort and
    the hard limit, because closing a context while Playwright waits in `newPage` can leave that
    call pending for good (seen in a stress test). The context is then closed in the background.
  - Checks, all deterministic:
    - DOM checks (`inspect.*`):
      - horizontal overflow, naming the outermost elements that stick out;
      - clipped text (warning);
      - article or search box not visible (display, visibility, opacity, size, position);
      - article text under 14px (warning);
      - navigation links that cannot be seen;
      - broken images;
      - more than one `h1` (warning);
      - console errors;
      - HTTP status other than 200;
      - search that does not load.
    - 16 axe-core rules (`a11y.*`; critical and serious are errors, the rest warnings). Inside
      the article and the search box only contrast is reported: the rest of that markup comes
      from the writer's Markdown and the platform, not the design.

    Each message ends with the viewport width, e.g. `(390px)`.

  - Screenshots: viewport-sized JPEG at quality 70, only as many as asked.
  - `axe-core` 4.14.1 is MPL-2.0. It is used unmodified as a dependency and injected into the
    page from its published file. `playwright-core` 1.61.0 is Apache-2.0.
  - Tests use real Chromium: `CHROMIUM_PATH`, or Playwright's own browser, which CI installs.
    They are skipped when no browser exists.
- **Why**: the spec asks for inspection with no host credentials, no arbitrary file or network
  access, bounded concurrency and closed contexts (§21). Answering everything in-process gives
  the inspection exactly the writer's preview, with nothing exposed to fetch. The port keeps
  the agent testable without a browser, and lets Phase 7 run Chromium in its own worker.
- **Not claimed**: this is not a reviewed sandbox. In production, Chromium must run in a worker
  with infrastructure-level egress rules (spec §21), and the design needs an independent
  security review. Chromium may still resolve hostnames, for example for `<link rel=preconnect>`
  or DNS prefetch; the CSP and the dead proxy stop the connections, not the lookups.
- **Rejected**:
  - Loading the preview over HTTP from the preview origin: it needs a network path and a
    capability URL inside the browser.
  - Puppeteer: Playwright is already used for the repo's browser tests.
  - Lighthouse: heavier, network-oriented, and not needed for these checks.

## ADR-025: The platform inspects layout changes when the agent finishes, within budgets

- **Status**: removed (2026-12-12) with ADR-024. One strategy is left: tools without
  inspection. The `single-shot` strategy and its benchmark went too.
- **Decision**:
  - Strategies (`GenerationStrategy`):
    - `single-shot`: one model call with `apply_changes` only; an invalid change fails the run
      (`invalid-design`);
    - `tools`: Phase 5;
    - `tools-and-inspection`: adds the `inspect_preview` tool and automatic inspection. It is the
      default when an inspector is configured.
  - `changeScope(before, after)` classifies the change against the last inspected design (spec
    §17's inspection strategy):
    - `redesign`: the manifest or a layout template changed, two or more templates changed, or
      more than 60 stylesheet lines were added;
    - `layout`: any other template change, or an added declaration that is not paint-only.
      Paint-only means color, background, borders' colors, shadows and similar; a custom
      property counts as paint-only when its value is a color;
    - `style`: anything else.
  - When the agent finishes and the scope is `layout` or `redesign`, the platform inspects:
    - the first two representative routes (home and a post), at 390, 768 and 1440 px;
    - with screenshots for a redesign, sent only to models that take images.

    The inspection is shown as an activity. If it finds errors, the grouped report goes back to
    the agent as a user message (with the screenshots), and the agent may repair it. This only
    happens while the inspection budget and a model turn remain. A `style` change is finalized
    after validation, with no browser.

  - The agent can also call `inspect_preview` (routes, viewports, screenshot) itself, under the
    same budget.
  - The report to the model groups diagnostics by code, route and message, with the widths
    where each appears (`"at": "390px, 768px"`). It lists errors first and keeps at most 20
    problems.
  - Budgets (§17): `maxInspections` 2 and `maxScreenshots` 4, next to Phase 5's tool calls, model
    turns, tokens and time. Screenshots per inspection: at most 2.
  - A failed inspection (browser crash) does not fail the run: the design passed validation.
    Cancelling during an inspection aborts it.
  - Metrics per generation (`Generation.metrics`):
    - time to first activity and to first preview;
    - duration;
    - validation failures;
    - inspections, their total time, and the error count of the last one;
    - screenshots sent.

    Event: `inspection.completed` (sequence, preview revision, errors, warnings, duration,
    automatic).
- **Why**: the spec asks for inspection where the change can break layout, and not for small
  style changes (§17). It asks for bounded repair cycles, and for no screenshots to models
  without image input. Inspecting on finish puts the browser where it pays: once per change
  set, not per tool call.
- **Rejected**:
  - Inspecting after every `apply_changes`: it multiplies browser time on intermediate states.
  - Leaving inspection only to the agent: a model can skip the check it most needs.
  - Sending screenshots to every model: providers without image input reject them.

## ADR-026: Anonymous `/@name` previews use the default design, with no design agent

- **Decision**: an anonymous preview imports the HackMD profile's public notes into a content
  snapshot and builds it with `buildSite` and the bundled default design. It is stored in the
  same draft artifact and served as before, with the engine's CSP. The V2 anonymous AI design
  and its budget (`VIBELOG_PREVIEW_AI_DAILY_LIMIT`) are retired. Previews the V2 builder made
  are rebuilt on the next visit. Claiming a blog no longer copies a preview's design; the new
  blog starts from the default design.
- **Why**: a V3 generation is an agent run with tool calls, validation and possibly browser
  inspection on a writer's preview session (ADR-022). Running one for every anonymous visitor
  needs its own budgets, abuse limits and session model, none of which exist yet. The default
  design shows the imported writing, which is what a preview is for; designing starts after the
  claim, in the Studio.
- **Rejected**:
  - Keeping the V2 builder for previews: it keeps Astro and IR V2 in the request path, and
    the preview would not look like what the writer gets after claiming.
  - A single-shot generation per preview (ADR-025's `single-shot`): still a model call per
    anonymous visit, with a cost that no limit covers today.
- **Cost**: a product loss. Visitors no longer see an AI-made look before signing up.

## ADR-027: Agent API v2 changes V3 design files; v1 is retired

- **Decision**:
  - `/api/agent/v2` keeps v1's pairing, grants, request keys, rate limits and operation model.
    The design endpoints work on V3 files:
    - `GET /design/guide` returns the design language (the engine's agent docs);
    - `GET /design` returns the draft revision id and its files;
    - `POST /design/validate` renders `{ baseRevisionId, changes }` against the blog's content
      without saving;
    - `POST /design` saves the changes as a new draft revision with source `agent`. It needs
      a request key and compares the base revision with the draft pointer (409
      `state_changed` when another save went first). It has no daily quota.
  - Publish is the V3 publish operation, and needs a grant with publishing permission.
  - The other mutations (sync, identity, selection, connect) keep `stateVersion`. That hash
    covers the blog row, not the V3 draft pointer: design saves are guarded by
    `baseRevisionId` instead.
  - Every route of `/api/agent/v1` answers 410 `api_version_retired` (since 2026-12-12; before
    that, pairing, the token poll and the session still answered).
  - CLI 1.0.0 targets v2 (`guide`, `design`, `validate` and `design --file` with
    `{ baseRevisionId, changes }`; the `contract` command is removed). A pinned 0.x
    `VIBELOG_AGENT_CLI_VERSION` is ignored with a warning, so the agent prompt stays off until a
    1.x CLI is published.
- **Why**: IR V2 no longer exists in the app, so v1's design contract cannot be served. A new
  path makes the break explicit: an old CLI gets a clear error instead of a design request with
  a different meaning. Comparing revisions is narrower than `stateVersion`, so a sync does not
  invalidate an agent's design edit.
- **Rejected**:
  - Changing v1 in place: old CLIs would send IR objects to an endpoint that expects files.
  - Translating IR V2 into V3 files: no V2 drafts are migrated (spec), and the translation
    would be a second design language to maintain.
  - Quota on design saves: a save renders and validates but runs no build or model; the
    request rate limits cover it.

## ADR-028: The app runs V3 only; V2 artifacts keep serving

- **Decision**:
  - Full cutover, with no runtime flag. Sync imports content snapshots, the dashboard and the
    Studio edit V3 design revisions, and publishing builds V3 releases. The app no longer
    imports the V2 builder or IR V2 design code on these paths.
  - Live V2 releases kept serving and could be restored until 2026-12-12 (ADR-019).
  - A blog with no V3 state gets it on first use: a content snapshot from its existing source
    artifact (no HackMD fetch) and a `system` revision of the default design.
  - The Studio is mounted at `/studio/` on the app origin, behind the writer's session. The
    preview app runs on `PREVIEW_ORIGIN` with capability URLs.
  - Generations are operations of type `design_generation`. The web process starts them and
    takes the preview hold; a worker runs them. Events go to a Postgres log that the web
    process polls for SSE.
  - Inspection is opt-in in production (`VIBELOG_INSPECTION=chromium`): the image has no
    Chromium and egress rules for it come in Phase 8.
  - Storage: content snapshots in `content` artifacts, release files in `release` artifacts.
    New additive tables hold Studio sessions, generations and their events. V2 tables and
    columns stay (no destructive migration).
- **Why**: two design paths in one app would double every test and leave writers with designs
  that can only be edited on one of them. Only the active-release flag decides what is live, so
  the old artifacts need no conversion.
- **Rejected**:
  - A per-blog flag between V2 and V3: every route and operation would need both paths, and a
    blog switched back would lose its V3 edits.
  - Migrating V2 drafts into V3 files: the spec rules it out, and V2 designs are IR presets
    with no file form.
  - Deleting V2 tables now: it cannot be undone, and a rollback to the V2 app needs them.

## ADR-029: Mermaid diagrams are drawn at build time with pele

- **Decision**:
  - The Markdown pipeline draws ` ```mermaid ` blocks with rehype-pele, which calls pele:
    a Mermaid-compatible renderer that runs in Node with no browser. A diagram is inline SVG in
    the post; readers load no script.
  - It runs after KaTeX and before Shiki. A block pele cannot draw stays a highlighted code
    block, as before.
  - A cleanup step after it keeps only static SVG elements (`security/diagram.ts`) and drops
    event handlers and unsafe URLs. `checkDocument` accepts an `<svg>` only when it is a
    diagram (`class="pele"`) made of those elements; any other SVG still fails the page.
  - `MARKDOWN_PIPELINE_VERSION` moves to `markdown-3`, so cached posts are drawn again.
- **Why**: Mermaid is common in HackMD notes and V2 showed it only as source. Drawing it at build
  time keeps pages script-free and works with the CSP as it is: diagrams use `style`
  attributes, which `style-src-attr` already allows, and no `<style>` element.
- **Rejected**:
  - `rehype-mermaid` (and Mermaid itself): needs Playwright and a Chromium at build time.
  - `remark-mermaidjs`: archived in March 2025, and also browser-based.
  - Mermaid in the browser: a script on every post page, which the CSP and the page check rule
    out for post content.

## ADR-030: A change the model is still writing is streamed as `file.delta`, shown and not applied

- **Context**: in the first 2 production runs (medians, from `design_generation_events`), the
  first tool call started about 55 s after the run started, and the first preview came about
  139 s after the request. How much of that is the model writing `apply_changes` arguments was
  not measured. Whatever it was, the Studio showed none of it: the agent loop read only text
  deltas, and ran tool calls after the whole response.
- **Decision**:
  - The agent loop also reads pi-ai's `toolcall_delta` events. Since pi-ai 1.9 every provider
    keeps the arguments parsed as they stream (`ToolCallArgumentsStream`), strings included.
  - `createChangeStream` reads the `changes` of an `apply_changes` call. A change's `type` and
    `path` count once the key after them, or the next change, has started, so a half-written
    path is never sent. The text fields (`content` of a write, `oldText` and `newText` of a
    replace) are sent as they grow.
  - Event: `file.delta` with `toolCallId` and `pieces`, one per field that grew: `change`
    (index), `path`, `op`, `field`, `offset` and `text`. The client cuts its copy of the field
    at `offset` and appends `text`. The offset also corrects text a parser revises (an escape
    sequence split across chunks).
  - Rate: at most one event per call every 300 ms, holding every field that grew; at most 600
    per model call, since every event is a row in the log (ADR-023 keeps 5,000 per
    generation). Appends are serial and cost about 0.3 s each on Neon (production event
    timestamps), and the tool call waits for them, so fewer rows means an earlier preview.
  - When the call or the stream ends, only the changes the client already shows are
    completed. A change first seen then is not sent: the call runs at once, so showing it
    would only delay the preview. A `file.delta` counts as the run's first activity
    (`firstActivityMs`).
  - Nothing is applied from a delta. The call still runs, and is validated, once the model has
    finished it; only then does the preview change.
  - Studio: the AI panel shows each change being written as a diff against the session's file
    and removes it when its `tool.completed` arrives (accepted: the preview has it; rejected:
    the activity says so). While a file is written, old lines after the last written one are
    not shown as removed, since the model may still write them.
- **Why**: the writer sees the design change within seconds of the model starting to write it,
  with no new trust in model output: the preview, the draft and validation are unchanged.
- **Measured with OpenCode Go and `glm-5.3-flash`** (2026-12-11, replaying the agent's own
  request; times from the request):
  - The provider streams top-level string arguments piece by piece: a flat `{path, content}`
    tool streamed in 112 pieces from 9.9 s to 42.7 s.
  - It sends a nested value whole when the call ends: `apply_changes` (an array of changes)
    arrived as one piece at about 45 s, with or without the `anyOf`, with
    `tool_stream: true`, with only that tool offered and without `temperature`.
  - So with this provider the panel shows nothing before the call ends. Without the
    end-of-stream rule above, the first production run sent 4 events there and delayed its
    preview by about 1.3 s. ADR-031 makes file text a top-level string.
- **Rejected**:
  - Applying partial changes to the preview: a half-written template or rule fails validation,
    and every apply is a render.
  - Sending the whole partial value each time: a 64 KiB file written in 300 ms steps would put
    megabytes in the log.
  - A side channel outside the event log: it would not survive the web and worker split
    (ADR-023).

## ADR-031: `apply_changes` takes its changes as one text, so file text streams

- **Status**: accepted. The text form is the only form of the agent tool; the JSON `changes`
  form and `scripts/patch-format-benchmark.ts` were removed on 2026-12-12 after the measurement
  below. The Agent API (ADR-027) is not an agent tool and keeps its JSON `changes`.
- **Context**: ADR-030 measured that OpenCode Go streams top-level string arguments but sends
  the `changes` array whole when the call ends, so the Studio shows nothing while the model
  writes a change.
- **Decision**: `apply_changes` takes `expectedSequence` and one `patch` string:

  ```text
  *** write styles/theme.css
  :root { --bg: #f6f1e7; }
  *** replace templates/home.liquid
  *** old
  <main>
  *** new
  <main class="journal">
  *** delete styles/old.css
  ```

  - Only whole lines in exactly these forms are markers. A write's content is the lines up to
    the next file marker, ending with a newline; a replace's texts are the lines between its
    markers, without the final newline.
  - `parsePatch` turns it into the same `WorkspaceChange`s, so validation and transactions are
    unchanged. A patch it cannot read is an `apply_changes` error that changes nothing.
  - The change stream parses the partial patch and counts a marker only once its line ends, so
    a half-written path is never sent. `file.delta` is unchanged.
  - Limitation: a file line that is exactly a marker (`*** new`, `*** write a.css`) cannot be
    written.

- **Measured** (2026-12-11, `scripts/patch-format-benchmark.ts`, OpenCode Go with
  `glm-5.3-flash`, strategy `tools`, memory event store, so without the ~0.3 s Neon append per
  event; 3 rounds, each prompt once per form per round, 30 runs). "First change seen" is the
  first `file.delta` for the patch form and the first preview for JSON, which sent no
  `file.delta` in any run. Medians of 3, JSON → patch:

  | Prompt                                     | First change seen (s) | First preview (s) |     Total (s) |
  | ------------------------------------------ | --------------------: | ----------------: | ------------: |
  | Calm editorial, serif headings, warm paper |            27.3 → 5.3 |       27.3 → 24.7 |   29.5 → 26.7 |
  | Warm, earthy palette                       |            11.1 → 4.3 |        11.1 → 7.4 |   12.7 → 11.8 |
  | Home page as a two-column card grid        |            13.0 → 6.9 |        13.0 → 9.9 |   14.9 → 12.0 |
  | Horizontal header navigation               |            11.2 → 4.6 |        11.2 → 8.0 |   13.2 → 11.9 |
  | Swiss-style magazine, bold masthead        |          168.0 → 95.2 |     168.0 → 142.3 | 172.4 → 148.1 |
  - All 15 runs per form: first change seen, median 13.6 → 6.5 s, under 15 s in 8 → 12. First
    preview, median 13.6 s in both; earlier with the patch form in 12 of the 15 pairs. Total,
    median 15.8 → 15.6 s.
  - All 30 runs completed. Rejected `apply_changes` calls: 1 per form (both in a masthead
    run); unreadable patches: 0. The independent browser check (2 routes × 3 widths) found
    errors in one JSON result (3 × `a11y.color-contrast`, masthead) and in no patch result.
    Output tokens 54,565 → 42,523 in total (no JSON escaping).
  - In the masthead runs the model read for several model calls before writing, so the patch
    form showed its first change at 42–103 s: it helps only once the model writes.
  - Looking at the 1440 px home pages side by side, the pairs are of similar quality. In the
    first card-grid run the patch result put the "文章" section heading into the grid as its
    first cell (the browser check does not catch this); it did not recur in the other two
    rounds, in either form.

- **Why**: the writer sees changes being written within seconds for every prompt that
  starts writing early, with no more rejected calls, browser errors or total time, and fewer
  output tokens.
- **Not measured**: the other configured providers. A provider that streams nested arguments
  also streams a top-level string, so no loss is expected there; this is not measured.
- **Rejected**: keeping JSON and asking providers for `tool_stream` (no effect with OpenCode
  Go, ADR-030).

## ADR-032: The model's reasoning is shown as progress, not kept

- **Context**: in two production generations after ADR-031, nothing reached the
  Studio for the first 62 s and 83 s; then changes streamed. The configured model
  (`glm-5.3-flash` through OpenCode Go) is a reasoning model, and pi-ai already reports its
  reasoning as `thinking_start` / `thinking_delta` / `thinking_end` events, which the agent
  ignored. Not measured: how much of that silence was reasoning rather than waiting for the
  provider.
- **Decision**: a new generation event, `assistant.thinking`, carries the time since the model
  started reasoning in the current call, the characters so far and an excerpt (the last 200
  characters, from a word on). The first is sent at once, then at most one per second and 300
  per model call; none once the model writes text or a tool call. The Studio shows "The AI is
  thinking before it changes the design. N s" with the excerpt, and clears both when the model
  writes, starts a tool or the run ends. The counter is kept out of the live region, so screen
  readers do not announce it every second.
- **Why**: the writer sees that the model is working within seconds of starting, at about 60
  stored events per minute of reasoning. The reasoning itself is not stored: it can be long, and
  only its progress matters to the writer.
- **Not changed**: how long the model reasons. Lowering the provider's reasoning effort could
  shorten it; that needs measured runs (quality and time), not done here.

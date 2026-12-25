# Architecture decisions

How Vibelog renders, previews, publishes and lets an agent change designs, and why. Each entry
states the decision as it stands, the reason and the alternatives rejected. Code comments refer
to these by number, so numbers are never reused.

## ADR-001: The engine is one package, `@vibelog/core`

- **Decision**: rendering, publishing, previews and the design agent live in `packages/core`
  (ESM, no database, HTTP server or Astro). The app (`packages/app`) supplies storage, HTTP and
  workers through ports. Dependency direction inside core: `content → shared`,
  `design → shared`, `renderer → content + design`, `publisher → renderer + content`.
- **Why**: the engine is testable without infrastructure, and the app's adapters are the only
  place that knows about Postgres, S3 or sessions.
- **Rejected**: a separate repository (duplicates CI, release and shared code).

## ADR-002: Markdown through our own unified pipeline

- **Decision**: `packages/core/src/content/markdown.ts` assembles unified, remark and rehype:
  - `remark-parse`, GFM, smartypants, then the HackMD compatibility, directive, math, gemoji
    and definition-list plugins (`content/plugins.ts`);
  - the rehype plugins (KaTeX as MathML, Mermaid diagrams: ADR-029), Shiki dual themes;
  - GitHub-slugger heading ids, raw HTML, stringify.
- **Why**: no hidden behavior. `@astrojs/markdown-remark` was tried first; it is a thin wrapper
  with surprises such as `ASTRO_PERFORMANCE_BENCHMARK`, which silently skips GFM and
  highlighting. Owning about 100 lines makes every step visible.
- **Parity**: golden fixtures (`tests/content.test.ts`) pin the HTML of six articles and the
  syntax CSS, so posts published before V3 render the same.
- **Rejected**: markdown-it or marked. HackMD compatibility, directives, definition lists and
  math are remark/rehype plugins; another parser means rewriting them and changing how existing
  posts render.

## ADR-003: Syntax colors as hashed classes, added on the HTML tree

- **Decision**: Shiki's inline `style` on tokens becomes `class="syntax-style-<sha256 12>"`, with
  one shared `assets/syntax.css`. A rehype plugin does this on the tree.
- **Why**: page checks can forbid inline styles from content, the CSS is shared and cacheable,
  and HTML is never edited with regular expressions.

## ADR-004: Restricted LiquidJS

- **Decision**: LiquidJS with in-memory templates only:
  - `strictVariables` with `lenientIf`, `ownPropertyOnly`, `outputEscape: 'escape'`, UTC dates;
  - parse, render and memory limits;
  - a tag allowlist (`assign capture case comment # for break continue cycle if unless render`)
    and a filter allowlist of pure filters;
  - `render` replaced by a subclass that accepts only literal paths inside the workspace, with
    cycle and depth (16) checks.

  Partials get no parent scope, so `site`, `author`, `nav`, `route`, `tags` and `text` are
  globals. Every context key is always present (null when absent).

- **Why**: `raw` would bypass escaping; `include` and `layout` share scope or read the file
  system; dynamic partial paths cannot be checked before rendering; strict variables turn AI
  typos into diagnostics instead of blank output.
- **Limits are cooperative**: LiquidJS checks them between steps. The hard stop is the render
  process, which is killed when it overruns (ADR-010).
- **Rejected**: Nunjucks or Handlebars (weaker sandboxing; Handlebars helpers are code); JSX or
  Astro components (code execution).

## ADR-005: Design markup is allowlisted HTML; trusted parts are inserted after checking

- **Decision**: template output is parsed with parse5 and checked against an element and
  attribute allowlist:
  - no script, style, iframe, form, SVG/MathML or `on*` attributes;
  - no `data-pagefind*` or `data-vibe*` attributes;
  - links only to site paths, `#`, `https:` and `mailto:`; no resources from another origin;
  - `style` attributes checked by the CSS policy.

  Platform components are empty `<vibe-*>` placeholders, swapped on the parse tree for trusted
  nodes, so article HTML is never re-checked as design markup. The page must re-parse to the
  same tree. The final document is checked again: only platform scripts and stylesheets, no
  `on*`, safe URLs.

- **Why**: the template text itself is AI-written; only the parsed tree tells what a browser
  will do. The stability check stops nesting tricks (`<p><div>`, table foster parenting).
- **Rejected**: DOMPurify-style sanitizing (silently changes the design instead of reporting
  it); regular expressions.

## ADR-006: CSS policy is an allowlist

- **Decision**: css-tree parses each stylesheet. At-rules and functions are allowlisted
  (`packages/core/src/security/css.ts`). Any `url()` is rejected, custom property values are
  tokenized and checked, and names are decoded before matching, so escapes do not hide `url`.
  The output is css-tree's serialization. Fonts are system stacks.
- **Why**: a deny-list misses new functions (`image-set`, `src()`, escaped names). Loading
  anything from CSS would let a design track readers.

## ADR-007: One renderer for preview and production

- **Decision**: `createRenderer().renderPage(...)` is the only way to make a page. A preview
  differs only by `noindex`, a `basePath` prefix on site paths and the preview runtime script
  (ADR-020). A test renders every route in both modes and compares the documents.
- **Why**: what the writer previews is what gets published.

## ADR-008: Search index from the content snapshot

- **Decision**: Pagefind's `addCustomRecord` indexes title and article text from the content
  snapshot, with tag filters and a date sort. The index identity is
  `sha256(content.id, site origin, record version)`, without the design, so a design change
  never rebuilds search. One Pagefind build at a time per process.
- **Why**: a design cannot hide, duplicate or poison what search finds, and the index is reused
  across design revisions.
- **Language**: records use the site language (`zh-Hant`). Pagefind's UI would pick Simplified
  Chinese strings for it, so the component sets `<pagefind-config lang="zh-TW">`.
- **Rejected**: indexing rendered HTML (`data-pagefind-body`).

## ADR-009: Previews in an opaque-origin iframe with capability URLs and CORS

- **Decision**: the Studio shows previews in `<iframe sandbox="allow-scripts">` without
  `allow-same-origin`, from a separate preview host. Authorization is a short-lived capability
  URL (`/s/<token>/…`), because an opaque origin sends no cookies. The preview host answers with
  `Access-Control-Allow-Origin: *`.
- **Why CORS**: from an opaque origin, module scripts and Pagefind's fetches are cross-origin
  requests, even to the host that served the page; without the header search never loads
  (the header is tested in `packages/app/tests/studio-server.test.ts`). `*` without credentials exposes nothing
  beyond what the capability URL grants.

## ADR-010: Untrusted design work runs in a pool of sandboxed render processes

- **Decision**:
  - Everything that parses or runs a design's templates or CSS is a job
    (`src/renderer/design-jobs.ts`), run in long-lived child processes
    (`src/renderer/process-pool.ts`), two by default.
  - Each job has a wall-clock limit (2 s). A process that overruns, runs out of memory or
    crashes is killed and replaced; its job fails with `render.timeout`,
    `render.out-of-memory` or `render.crashed`. The queue is bounded (256; beyond it
    `render.busy`).
  - Each process runs with `--max-old-space-size` (128 MiB), `--disallow-code-generation-from-strings`,
    an empty environment and Node's permission model: read access only to the package and its
    dependencies; no writes, network, child processes, workers or native addons.
  - Article HTML never enters the process. Trusted components and the final checks run in the
    parent.
  - `createRenderer({ isolation: 'inline' })` skips the processes, for tests and benchmarks.
- **Why processes, not `worker_threads`** (measured on Node 26.12.1): `maxOldGenerationSizeMb`
  was not enforced on a worker (a 32 MiB limit, a 4.9 GB heap), and `--max-old-space-size`
  cannot be passed to one. A process also gets the permission model and its own address space.
  Processes are reused, so the ~0.2 s startup is paid once.
- **What the sandbox is**: the untrusted input is Liquid, which LiquidJS interprets; designs never
  run JavaScript (ADR-004). The process limits are a second layer for a LiquidJS bug. Node
  documents its permission model as a seat belt, not a guarantee. An OS boundary (a separate
  service without credentials or network) would be the next layer.
- **Source mode**: tests run the TypeScript sources; the render process uses Node's type
  stripping and `src/renderer/source-hooks.mjs`. `tsx` fails under `--permission`.
- **Tests**: `tests/isolation.test.ts`.

## ADR-011: Package scripts are TypeScript run with `tsx`

- **Decision**: `packages/*/scripts/*.ts` are in the package's `tsconfig.json`, run with `tsx`
  and import `../src/*.js`.
- **Why**: type-aware lint covers them, and they need no build step.

## ADR-012: Caches are per renderer and keyed by everything that changes output

- **Decision**: `createRenderer()` owns every cache; nothing is global.
  - Checked designs by workspace hash (32); route manifests by content snapshot id (8); finished
    pages by renderer version, snapshot, design hash, route, mode, preview path and site URL (up
    to 64 MiB); parsed templates inside each render process (16).
  - Limit failures (`render.*`) are never cached. A design error is cached like a result.
- **Diagnostics** name the workspace file and, where known, line and column; markup problems
  quote the tag; render failures name the route. LiquidJS has no file names for in-memory
  templates, so the failing token's source text identifies the partial.

## ADR-013: Every page carries the platform's Content-Security-Policy

- **Decision**: the head starts with a `<meta http-equiv="Content-Security-Policy">`
  (`CONTENT_SECURITY_POLICY` in `src/renderer/head.ts`):

  ```
  default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self';
  style-src-attr 'unsafe-inline'; img-src 'self' https: data:; font-src 'self';
  connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none';
  upgrade-insecure-requests
  ```

  The final document check requires exactly this policy and rejects any other `http-equiv`. The
  app also sends it as a header on the public host, with `frame-ancestors 'none'`.

- **Why each exception**: `'wasm-unsafe-eval'` for Pagefind; `style-src-attr 'unsafe-inline'`
  for checked design `style` attributes, Pagefind's UI and diagrams; `img-src https:` for images
  posts link to; `img-src data:` for Pagefind's icon (designs and posts cannot add `data:`).
- **Why a `<meta>`**: a release stays static files that any host serves correctly.

## ADR-014: Design edits are transactions over a sequence-numbered workspace

- **Decision**: a design changes only through `applyTransaction`
  (`packages/core/src/workspace/transaction.ts`): an expected sequence and a list of `write`,
  `replace` and `delete` changes. The changes apply to a copy; paths, limits, the manifest,
  templates and CSS are checked; one route of each kind is rendered. The result is the new state
  with the next sequence, or diagnostics and the unchanged last good state.
- **Conflicts**: `conflict: true` when the changes were written against something no longer
  there: another sequence, a missing file, or `replace` text found zero or several times. The
  writer reads again and retries.
- **Why**: all-or-nothing edits, so a preview never shows a half-applied step. Rendering every
  route kind catches errors only one template has (the 404 page is the usual one).
- **Literal replacement**: `newText` is spliced in, not passed through `String.replace`, so `$&`
  stays as written.

## ADR-015: Design revisions are immutable rows over content-addressed workspaces

- **Decision**: `DesignRevision` (id, blog, parent, workspace hash, engine version, source,
  prompt) and a `DesignStore` port with no update or delete. In Postgres: `design_workspaces`
  (files by hash, at most 512 KiB), `design_revisions_v3`, `content_snapshots` and
  `blog_v3_state` (the blog's current snapshot and draft revision).
- **The database enforces** same-blog references with composite foreign keys on `(blog_id, id)`,
  and deleting a blog removes its rows. Immutability is enforced by the code only (no trigger).

## ADR-016: Content snapshots are stored as a manifest plus hashed post bodies

- **Decision** (`packages/core/src/content/storage.ts`): one object per post body, named by the
  hash of its JSON, then `snapshot.json`, written last. Reading checks each body against its name
  and the snapshot against its id, so a damaged store is an error, never trusted HTML.
  `readContentManifest` reads everything except bodies.
- **Incremental import**: each post's Markdown result is cached under
  `sha256(MARKDOWN_PIPELINE_VERSION + "\n" + markdown)`; a re-import processes changed posts only. The
  snapshot is identical with or without the cache (tested).
- **`MARKDOWN_PIPELINE_VERSION` is bumped by hand** when a plugin, its options, Shiki or KaTeX
  change. A forgotten bump serves stale HTML for unchanged posts until the cache is cleared.
- **Why**: Markdown processing is the slowest step. The cache holds trusted HTML, so it lives
  where designs and users cannot write.

## ADR-017: A release is validated as a whole before anything is uploaded

- **Decision** (`packages/core/src/publisher/release.ts`, `css-visibility.ts`):
  - `scanRelease` lists the built directory with `lstat`; symlinks, devices and sockets are
    errors.
  - `validateRelease` checks that every route, feed, sitemap, Markdown export and platform asset
    is present and nothing else (apart from `pagefind/`); every HTML file passes the final
    document check again; every post page has one `vibe-post-content`; site-relative links
    resolve (a broken link from the design is an error, inside an article a warning); the
    design CSS does not hide the article or search box; size limits (100,000 files, 32 MiB per
    file, 2 GiB in all).
- **The CSS hiding check is static and narrow**: it reports rules whose selector (type, class,
  id, `:root`, descendant and child combinators) certainly matches the chain to the article or
  search box and that hide it. Anything else is skipped, never guessed.
- **Why before upload**: a failed validation leaves nothing to clean up. Hashes are checked again
  while uploading, so what was validated is what is uploaded.

## ADR-018: Publishing is build → validate → upload → record → compare-and-swap activate

- **Decision** (`packages/core/src/publisher/publish.ts`):
  - Each step runs only if the previous succeeded; a failure leaves the live site as it was.
    `PublishError.failure` is `invalid`, `storage`, `conflict` or `not-found`.
  - Ports: `ReleaseStore` (`put`, `discard`) and `ReleaseRegistry` (`record`, `get`, `live`,
    `activate(blog, release, expectedLiveId)`).
  - Upload stops starting new files at the first failure and lets running uploads finish before
    discarding the partial release.
  - A failed record keeps the files: the record may have committed anyway, and a record without
    files would be a rollback target that serves nothing.
  - Activation is a compare-and-swap on the live release id; of two racing publishes exactly
    one wins, the other gets `conflict` and its release stays recorded.
  - Rollback is the same compare-and-swap to an earlier release, with nothing rebuilt.
- **Directory host** (`createDirectoryReleaseHost`, for local use): releases under
  `<root>/<blog>/releases/<id>/`, and `current`, a symlink replaced by `rename(2)`.

## ADR-019: Releases live in `published_releases`

- **Decision**: a release row names its engine version, content snapshot, design revision and
  manifest hash. One active row per blog (unique index).
- **`activateReleaseIfLive`** locks the blog row (`SELECT … FOR UPDATE`) and then compares the
  active release, so it also serializes a blog's first publish.
- **`recordV3Release`** inserts the row inactive, only for a ready `release` artifact of the same
  blog.
- **Every column is required** (`0014_drop_pre_v3_releases`), and the manifest hash is checked
  as 64 hex characters. That migration deleted the releases from before V3 and handed their files
  to artifact cleanup; a blog whose live release was one of them has none until it publishes.

## ADR-020: The Studio and the preview are two apps on two origins

- **Decision**: `packages/app/src/studio/` holds two Hono apps. `createStudioApp` serves the
  Studio page, its client (`src/studio-client/`, React and CodeMirror 6 bundled by esbuild) and a
  JSON API over the engine's preview service, at `/studio/` behind the writer's session.
  `createPreviewApp` serves only capability URLs, `/s/<token>/<sequence>/<site path>`, on
  `PREVIEW_ORIGIN`.
- **Preview origin** (extends ADR-009): every response repeats the page CSP as a header with
  `frame-ancestors <studio>` and `sandbox allow-scripts`, sends `Referrer-Policy: no-referrer`
  and `Access-Control-Allow-Origin: *`, uses no cookies, and is `no-store` except hashed CSS and
  Pagefind files.
- **Capability token**: 32 random bytes; only its SHA-256 is stored. It expires with the session
  (2 hours). The sequence in the URL picks one of the last few workspace states; an older one
  answers 410, so a stale frame never shows a newer design than its URL.
- **On-demand rendering**: only the requested route, with the session's workspace and the
  snapshot pinned when the session opened. A Pagefind index per snapshot, built lazily.
- **Preview runtime** (`/__vibe/preview.js`): posts `vibe:page` and throttled `vibe:scroll` to
  the Studio's origin, accepts only `vibe:scroll-to` and `vibe:style-draft` (ADR-034) from it,
  and cancels links that leave the preview. The Studio accepts a message only from its own
  frame with origin `"null"` and validates every field (`src/studio-client/protocol.ts`).
- **Studio origin**: CSP `script-src 'self'`, `frame-src` the preview origin only,
  `frame-ancestors 'none'`. Every write needs `Origin: <studio>` and a JSON body.
- **Rejected**: previews on the Studio origin with `allow-same-origin` (design output would run
  with the writer's cookies); a cookie on the preview host (an opaque origin cannot send it);
  `srcdoc` frames (inline scripts, no real URLs, no Pagefind).

## ADR-021: Edits apply to a session; Save commits a revision; undo walks committed revisions

- **Decision**:
  - **Edits** are workspace transactions (ADR-014), one per pause in typing (250 ms). A failed
    one changes nothing; its diagnostics go to the panel and the gutter, and the text stays in
    the editor. A conflict makes the client adopt the newer session and resend its buffers.
  - **Save** commits the session's workspace as a revision whose parent is the session's base,
    then moves the draft pointer with a compare-and-swap (`draft-changed` if another session
    moved it).
  - **Undo** moves the draft to the base revision's parent; **redo** follows a stack of undone
    revisions that Save clears. Both need a saved session or an explicit discard.
  - **Restore** saves the chosen revision's workspace as a new revision; history is never
    rewritten.
- **Why**: typing should not create hundreds of revisions, and the draft holds only validated
  designs the writer chose to keep. Undo works the same across AI and manual changes.

## ADR-022: A generation is an agent run on the writer's preview session

- **Decision**:
  - A generation edits the writer's preview session with the same transactions as the editor.
    Every accepted `apply_changes` is a new session sequence, so the preview shows it at once; a
    rejected call changes nothing and returns its diagnostics to the agent.
  - **Hold**: while a generation runs, manual edits, save, discard, undo, redo and restore answer
    `generation-running`. One generation per blog may be queued or running.
  - **Start** from the committed design (unsaved edits need `discard: true`). The run is pinned
    to blog, owner, content snapshot, base revision, provider, model, prompt and engine version.
  - **Success**: the final workspace is saved as an `ai` revision and the draft pointer moves
    with a compare-and-swap; a changed draft or snapshot fails the commit and nothing is
    overwritten.
  - **Failure, cancellation, exhausted budget, refused commit**: the hold is released and the
    last valid design stays in the preview as unsaved edits; the writer accepts or discards it.
  - **Agent**: pi-ai's streaming API, one model call per turn, seven domain tools
    (`list_files`, `read_file`, `get_content_profile`, `get_route_context`,
    `get_component_catalog`, `apply_changes`, `validate`). No shell, file system, network,
    database, git or publish access. The prompt's design-language guide is generated from the
    validators' allowlists. Workspaces up to 64 KiB are inlined in the first message.
  - **Budgets** (`packages/core/src/agent/prompt.ts`): 8 model turns, 24 tool calls, 400,000
    tokens and 5 minutes, checked before every model or tool call; the deadline also aborts a
    request in flight.
- **Why**: one mutation path for people and the agent means one set of checks, one history and
  one preview protocol.
- **Rejected**: a separate generation workspace merged at the end (a second copy of every rule,
  and nothing visible until the merge); committing every step as a revision (an aborted run
  would leave half a redesign as the draft).

## ADR-023: Generation events are a numbered log, streamed over SSE

- **Decision**:
  - Every event is appended to the generation's log with the next `seq` (`GenerationStore`;
    Postgres in the app, at most 5,000 events per generation). Text deltas are coalesced (120 ms
    or 400 characters).
  - The SSE endpoint sends `id: <seq>`; a reconnect resumes with `Last-Event-ID`. When older
    events are gone (`firstSeq` past the reader), it sends `reset` with the current generation.
    Keep-alive every 15 s; a disconnect does not affect the run.
  - One terminal state and event per generation, whoever writes it (the run, cancellation or
    recovery). Cancellation is a flag the run checks before every step plus an abort of the
    model request.
  - A worker runs the generation (operation type `design_generation`); the web process polls
    the log for SSE. A generation is executed at most once: when the operation is delivered
    again after a crash, `execute` finds it already started and ends it as failed
    (`interrupted`, recoverable), releasing its session.
- **Why**: monotonic sequences, resumption and one terminal state, across web and worker
  processes, without database notifications.
- **Rejected**: WebSockets (cancel is a plain request); streaming from the running process's
  memory (breaks with more than one instance).

## ADR-024, ADR-025: removed

Browser inspection of generated designs (Playwright, axe-core, a repair loop) and the
single-shot strategy. Removed on 2026-12-12: production never enabled inspection, and it cost a
Chromium dependency and its tests. The agent relies on `validate` and transaction diagnostics.

## ADR-026: Anonymous `/@name` previews use the default design, with no design agent

- **Decision**: an anonymous preview imports the HackMD profile's public notes into a content
  snapshot and builds it with `buildSite` and the default design. Claiming a blog starts from the
  default design.
- **Why**: a generation per anonymous visitor would need its own budgets, abuse limits and
  session model. The default design shows the imported writing; designing starts after the
  claim, in the Studio.
- **Cost**: visitors do not see an AI-made look before signing up.

## ADR-027: Agent API v2 changes design files; v1 is retired

- **Decision**:
  - `/api/agent/v2` has pairing, grants, request keys, rate limits and operations. Design
    endpoints: `GET /design/guide` (the engine's agent docs), `GET /design` (draft revision and
    files), `POST /design/validate` (render `{ baseRevisionId, changes }` without saving) and
    `POST /design` (save as an `agent` revision; needs a request key; 409 `state_changed` when
    the base is no longer the draft).
  - Publish needs a grant with publishing permission. Sync, identity, selection and connect use
    `stateVersion`, a hash of the blog row; design saves use `baseRevisionId` instead.
  - Every `/api/agent/v1` route answers 410 `api_version_retired`.
  - CLI 1.x targets v2. A pinned 0.x `VIBELOG_AGENT_CLI_VERSION` is ignored with a warning.
- **Why**: v1's design contract (IR V2) no longer exists; a new path gives an old CLI a clear
  error instead of a request with a different meaning. Comparing revisions is narrower than
  `stateVersion`, so a sync does not invalidate an agent's design edit.
- **Rejected**: changing v1 in place; translating IR V2 into files; a quota on design saves (a
  save runs no build or model; rate limits cover it).

## ADR-028: The app runs V3 only

- **Decision**: sync imports content snapshots, the dashboard and Studio edit design revisions,
  and publishing builds V3 releases. A blog with no V3 state gets it on first use: a content
  snapshot from its source artifact and a `system` revision of the default design. Content
  snapshots are `content` artifacts and release files `release` artifacts.
- **Why**: two design paths would double every test and leave designs editable on only one of
  them.
- **Rejected**: a per-blog V2/V3 flag; migrating V2 drafts (IR presets have no file form).

## ADR-029: Mermaid diagrams are drawn at build time with pele

- **Decision**: ` ```mermaid ` blocks are drawn by rehype-pele (pele: a Mermaid-compatible
  renderer in Node, no browser) as inline SVG; readers load no script. It runs after KaTeX and
  before Shiki; a block pele cannot draw stays a code block. A cleanup step keeps only static
  SVG elements (`security/diagram.ts`), and `checkDocument` accepts an `<svg>` only as such a
  diagram (`class="pele"`).
- **Why**: Mermaid is common in HackMD notes. Build-time drawing keeps pages script-free under
  the existing CSP (diagrams use `style` attributes, which `style-src-attr` allows).
- **Rejected**: `rehype-mermaid` and Mermaid itself (need Chromium at build time);
  `remark-mermaidjs` (archived, browser-based); Mermaid in the browser (a script on every post).

## ADR-030: A change the model is still writing is streamed as `file.delta`, shown and not applied

- **Context**: in the first production runs, the first preview came about 139 s after the
  request (median of 2), and the Studio showed nothing while the model wrote its tool call.
- **Decision**:
  - The agent loop reads pi-ai's `toolcall_delta` events. `createChangeStream`
    (`agent/change-stream.ts`) parses the partial `apply_changes` patch (ADR-031); a path counts
    once its marker line ends, and file text is sent as it grows.
  - Event `file.delta`: `toolCallId` and `pieces` (`change`, `path`, `op`, `field`, `offset`,
    `text`). The client cuts its copy at `offset` and appends `text`.
  - At most one event per call every 300 ms and 600 per model call, since each is a row in the
    log and appends are serial (about 0.3 s each on Neon).
  - When the call ends, only changes the client already shows are completed; the call then runs
    at once.
  - Nothing is applied from a delta. The call is validated and applied only once complete.
  - The AI panel shows each change as a diff against the session's file and removes it when
    `tool.completed` arrives.
- **Why**: the writer sees the change within seconds of the model writing it, with no new trust
  in model output.
- **Rejected**: applying partial changes (half-written templates fail, every apply is a render);
  resending the whole partial value (megabytes in the log); a side channel outside the log
  (would not survive the web and worker split).
- **Amended by ADR-034**: the stylesheets in a draft are shown in the preview, checked, as an
  overlay; nothing is applied to the session until the call is complete.

## ADR-031: `apply_changes` takes its changes as one text, so file text streams

- **Context**: OpenCode Go streams top-level string arguments piece by piece but sends a nested
  array (the former JSON `changes`) whole when the call ends.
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

  - Only whole lines in exactly these forms are markers. A write's content runs to the next file
    marker and ends with a newline; a replace's texts are the lines between its markers, without
    the final newline.
  - `parsePatch` (`agent/patch.ts`) turns it into `WorkspaceChange`s, so validation and
    transactions are unchanged. An unreadable patch is an error that changes nothing.
  - Limitation: a file line that is exactly a marker cannot be written.
  - The Agent API (ADR-027) is not an agent tool and keeps JSON `changes`.

- **Measured** (2026-12-11, OpenCode Go with `glm-5.3-flash`, 5 prompts × 3 rounds per form):
  first change seen, median 13.6 s with JSON → 6.5 s with the patch; first preview and total
  time about the same; output tokens 54,565 → 42,523; one rejected call per form, no unreadable
  patch. Other providers were not measured.
- **Rejected**: keeping JSON and asking providers for `tool_stream` (no effect with OpenCode Go).

## ADR-032: The model's reasoning is shown as progress, not kept

- **Context**: in two production generations after ADR-031, nothing reached the Studio for the
  first 62 s and 83 s. The model reasons first, and pi-ai reports it as `thinking_*` events.
  How much of the silence was reasoning rather than provider wait was not measured.
- **Decision**: event `assistant.thinking` carries the time since reasoning started in the
  current call, the characters so far and an excerpt (last 200 characters). The first is sent at
  once, then at most one per second and 300 per model call; none once the model writes text or a
  tool call. The Studio shows a counter and the excerpt, outside the live region.
- **Why**: the writer sees that the model is working within seconds. The reasoning itself is not
  stored.
- **Not changed**: how long the model reasons; lowering reasoning effort needs measured runs.

## ADR-033: Self-hosting is one container or one Compose file, with no object store

- **Context**: self-hosting needed PostgreSQL, MinIO, a bucket-init job, a migration job, web
  and worker, and a mail service before the first sign-in.
- **Decision**:
  - `OBJECT_STORE=filesystem` is allowed in production with an absolute path. Web and worker
    must share the directory, so it serves one machine only.
  - `EMAIL_PROVIDER=log` writes sign-in links to the log, with a warning at startup.
  - The image's `aio` target (published as `VERSION-aio`) adds PostgreSQL 17 to the runtime.
    `dist/aio-main.js` keeps the database, sites and generated secrets (database password,
    `BETTER_AUTH_SECRET`) under `/data`, runs migrations at each start, then web on `PORT` and
    worker on loopback, as the non-root `vibelog` user. Email defaults to Resend when
    `RESEND_API_KEY` is set, otherwise to the log.
  - `compose.selfhost.yml` drops MinIO and builds the database URLs from `POSTGRES_*`.
- **Why**: one `docker run` gives a working instance to try; the managed deployment is
  unchanged.
- **Trade-offs**: one process tree means one failure domain, and if any process exits the
  container stops. Backups are of the `/data` volume. Anyone who can read the log of a `log`
  provider can sign in.
- **Verified**: `.github/scripts/aio-smoke.mjs` (CI) signs in, connects a HackMD fixture,
  publishes, restarts the container and checks the session and blog survive.

## ADR-034: Validated CSS drafts reach the preview while the model writes

- **Context**: with ADR-030 the writer reads a change as a diff while the model writes it, but
  the preview changes only once the whole call is written, validated and accepted. The system
  prompt has the model change the palette and type in `:root` first, which is what the writer
  most wants to see early.
- **Decision**:
  - The Studio client builds the overlay from its drafts (`studio-client/style-draft.ts`):
    each stylesheet in the manifest that a draft changes, with its drafts applied in order
    (a replacement once its old text is found exactly once), cut to its last complete rule.
    Templates are not drafted.
  - At most every 250 ms, with one request in flight, it posts the overlay to
    `POST /api/sessions/:id/style-draft`. `PreviewService.checkStyleDraft` checks the session
    owner and the size, and the render process runs `checkStylesheet` (the CSS policy of
    published designs). The answer is the canonical CSS, or null. One limit,
    `MAX_STYLE_DRAFT_LENGTH` in core, bounds the route, the service and the frame; when a
    request fails, the Studio removes the draft rather than leave a stale one.
  - The Studio sends the checked CSS to the frame as `vibe:style-draft`. The runtime keeps it in
    one constructed stylesheet (`CSSStyleSheet.replaceSync` and `adoptedStyleSheets`), after
    the design's own. It cascades over the current design, so rules not rewritten yet stay as
    they are. `''` removes it; so does a new page, and the Studio sends it again after a page
    load.
  - The overlay is cleared on `tool.completed` (an accepted call arrives as a new sequence, a
    refused one is gone), on a new sequence, and at the end of the run. The preview bar shows
    "Draft styles" while one is applied.
  - No event, agent or log change: drafts are built from the `file.delta` events the client
    already has.
- **Why**: the writer sees colors and type change while the model is still writing, with the
  same CSS policy as everything else the preview shows. The frame's CSP stays
  `style-src 'self'`: a constructed stylesheet is not a `<style>` element, and the preview
  allows `https:` images, so unchecked CSS must never reach it.
- **Trade-offs**: one render-process job per tick per writing session. A rule the overlay drops
  (a replacement that removes it) shows until the call is accepted. A value that is still
  being written can show for one tick.
- **Rejected**: an event per draft (each is a serial log row, ADR-030); applying drafts to the
  session (every apply is a render and a sequence); relaxing the frame's CSP for inline styles.
- **Verified**: `scripts/studio-smoke.ts` ("styles show in the preview while the AI writes
  them"), with a scripted model at 150 tokens per second: the drafted background shows while
  the frame still has the old sequence, the badge goes once the call is accepted, and a refused
  call's draft is removed.

## ADR-035: The AI changes the design, never the writer's words

- **Context**: writers distrust AI that touches their text (the UX research cites reactions to
  Substack's AI detection, Ghost users leaving over AI, and Apple's rewritten BBC headlines),
  while they welcome help with layout. VibeLog's AI already had no tool that writes content, and
  article bodies come from the platform (`<vibe-post-content>`), but a design could still
  rewrite the writer's fields with Liquid filters, or add words of its own in templates and CSS.
- **Decision**:
  - `writerTextProfile` (`security/writer-text.ts`) lists where a design puts words on the page:
    text with letters in template HTML (not attributes, comments or entities); Liquid strings
    that are output, assigned or added with `append`, `prepend`, `replace*` or `default` (not to
    URLs); filters other than `default`, `escape`, `escape_once`, `size`, `strip` and
    `url_encode` on the writer's fields (a last property of `title`, `description`, `name`,
    `bio` or `text` outside `text`, `nav` and `route`, or a variable assigned straight from one);
    and strings with letters in CSS `content`. It runs in the render process (job
    `writer-text`), as every parse of design input does.
  - A transaction by the AI (`PreviewService.applyGeneration`) compares the profiles before and
    after the change. An entry whose kind and text are new is an error, `design.writer-text`,
    unless it is text from the writer's request. Moving words already in the design is allowed.
  - The writer's own edits (Style panel, Source, agent API v2) are not checked: their words are
    theirs.
  - The system prompt and the design docs say so, and the Studio's AI panel and the landing page
    tell the writer.
- **Why**: the promise is enforced where the AI's changes are accepted, not only asked of the
  model, and the bundled design already follows it (UI words come from `text.*`).
- **Limits**: aliases beyond a direct `assign` (for example through `capture`) are not traced;
  CSS can still hide text, which is not checked; `text-transform` and `line-clamp` change how
  words look, not what they are. Date formats are checked for words of their own, but `%B` and `%A`
  show month and weekday names in English. Strings are counted wherever Liquid writes them, so
  `{% cycle 'odd', 'even' %}` in a class attribute is refused too (use `:nth-child`).
- **Trade-offs**: AI summaries, SEO descriptions or taglines are out of reach unless the writer
  turns them on, labeled as AI-written.

## ADR-036: Blog DNA, a starting look read from the writer's notes

- **Context**: every blog, its `/@name` preview included, started from the same bundled design,
  although VibeLog already holds each import's `SourceProfile` (average length; how many posts
  have code, images or math). The UX research found no writing platform that derives a design
  from the writer's own content, and suggests doing it with rules, visibly, and editably.
- **Decision**:
  - `blogDna` (`design/style.ts`) maps the profile to a curated theme and a column width. The
    first rule that matches decides: code in most posts gives Classic and a 52rem column; images
    in most posts give the same; long reads give Paper. Otherwise the default look stays, and no
    note is shown. Each rule that fired is a note in plain words (`saw`, `chose`).
  - `applyBlogDna` writes the theme's values and the width into the first `:root` block of the
    design's main stylesheet. It is used for the `/@name` preview build and for a new blog's
    first draft (`prepare`). Drafts that exist are never changed.
  - The look is explained where it shows: a line on the preview page, and a "From your writing"
    card in the Studio's Style panel with "Use these" and "Default look". Both are ordinary
    edits, with the same preview, undo and save.
  - The curated themes and the `:root` writer move to core and are shared with the Studio
    client through `@vibelog/core/style`, a module with no Node imports.
- **Why**: rules are cheap, deterministic and testable, and curated themes already meet the
  token contract and its contrast checks, so the DNA never invents colors. Applying the look by
  default shows the writer's own blog at its best on first sight; the visible note and the
  one-click default keep the choice theirs.
- **Limits**: no rules for tone or language yet (the font stacks already cover Traditional
  Chinese); the thresholds are `SourceProfile`'s, not tested with writers; the agent's
  `get_content_profile` does not carry the notes, since it reads the content snapshot, not the
  source profile; the design itself shows the result.
- **Amended by ADR-037**: the Studio card shows three starting directions in place of "Use
  these", and a look picked on the preview page wins over the suggestion for the first draft.

## ADR-037: Three starting directions, and dice to explore curated looks

- **Context**: ADR-036 gives one starting look. The UX research points to offering several
  meaningfully different results side by side (Lovable's three directions, Stitch's variants,
  Luminate's dimensions, Apple's HIG) and to near-free exploration (Substack's dice and "Shuffle
  all"). Lovable draws its directions with placeholder text; VibeLog has the writer's own.
- **Decision**:
  - `blogDirections` (`design/style.ts`) gives three directions for a Blog DNA: the suggested
    one first, then two that differ in typeface, light or dark, and tone. Code: Classic,
    Terminal, Paper. Images or nothing notable: Classic, Paper, Night. Long reads: Paper,
    Classic, Night. All three keep the suggested column width, which follows the content.
    `themeTraits` names each in plain words (e.g. "Serif, Light, Warm").
  - The `/@name` page shows the three as small cards drawn by the app in each theme's colors and
    typeface, with the writer's real blog title and two latest posts (`profile_previews
    .sample_posts`, kept by each build). The full preview below keeps the suggested look. Each
    card is a link (`?look=key`, no script), counted as `direction_pick`.
  - The pick travels with the claim (`/@name/edit?look=`, through sign-in, as a hidden field),
    is checked against the curated theme keys, and is kept on the new blog
    (`blogs.starting_look`). `startingDesign` builds the first draft from it, at the width the
    notes ask for; without a pick it is Blog DNA as before. Existing drafts are never changed.
  - The Style panel shows the three directions as buttons, with "Default look"; dice for theme,
    accent and typeface; and "Shuffle all", which draws from every curated theme × accent ×
    typeface other than the current one, keeping the column width. A random accent must reach a
    4.5 contrast on the background, stricter than the panel's warning at 3, so a link in a random
    look always reads as one. All are ordinary edits, with the same preview and save.
  - Migration 0016 adds the two nullable columns; nothing else changes.
- **Why cards and not builds**: each build fingerprints its stylesheet into every page, so one
  build cannot serve three looks; three builds would triple the worker time and storage of every
  anonymous preview. The cards cost nothing extra and still show the writer's own words.
- **Limits**: token-only directions can look alike; three is Lovable's number, not a tested one;
  the cards show titles, not the writer's real layout or column width; there is no control to
  mix directions ("B's typeface on A") beyond picking one and changing a single option; an
  existing preview shows its cards with the blog title only until its next rebuild; Undo in the
  Studio discards all unsaved changes rather than the last roll.
- **Amended by ADR-044**: the preview page no longer offers the three looks, and a claim no longer
  carries one. ADR-045 replaces the Studio's directions, dice and "Default look".

## ADR-038: Next steps and knobs from each AI run

- **Context**: After a run, the AI panel offered the same five ideas whatever the result, and a
  change such as "bigger headings" left nothing to fine-tune but another prompt. The UX research
  points to follow-ups specific to the result (OpenAI's intelligent UI) and to turning a vague
  wish into a few named controls (Luminate, Figma).
- **Decision**:
  - A new agent tool, `suggest_next`, takes 2–4 next steps, each a label (≤ 40 characters) and the
    request it puts in the prompt (≤ 240). `cleanSuggestions` keeps them to one line each and
    drops repeated labels; fewer than two left is an error the agent can fix. The run emits
    `suggestions.updated`, kept in the event log like every event. A reply whose only tool calls
    are `suggest_next` ends the run: it needs no model turn to answer. Mixed with other tools it
    runs like any tool, and a later list replaces it. The prompt asks for it last, with the
    reply, and never for steps that ask for the writer's words (ADR-035).
  - After a completed run with next steps, the AI panel shows them as "Next" chips in place of
    the starting ideas. A click fills the prompt and starts nothing.
  - `manifest.json` takes an optional `knobs` list (at most 4) of `{label, token, min, max, step,
    unit}`, versioned with the design and changed through transactions like any file. Each knob
    is a slider in the Style panel ("Adjust") that writes its token in the first `:root` rule,
    snapped to its steps, through the same preview, undo and save as every Style edit.
  - `checkDesignKnobs` (run by `compileDesign`, errors, so a bad knob is refused) asks that the
    range has at most 200 steps; the token is declared in that `:root` rule as a plain number in
    the knob's unit (rem, em, px, % or none) within the range, which keeps colors and fonts out;
    something reads it with `var()`; and every position stays readable: a font size of `html`,
    `body` or `:root` from 1rem (16px, 100%), other font sizes from 0.75rem (12px), line heights
    from 1.2 (not px). A plain number in a font size counts as em.
- **Why a tool call and the manifest**: a typed, bounded tool argument needs no parsing of the
  reply and costs no turn; knobs in the manifest travel with the design, its history and its
  exports, and the validator sees them with the CSS they move.
- **Limits**: the steps are only as good as the model's sense of the result; a knob moves one
  existing token, never structure; colors have no knob (the theme and accent controls cover
  them); the floors check `font-size` and `line-height` declarations that read the token
  directly, not values derived from it through another custom property. The app uses the
  workspace's core and the CLI validates through the server, but the published `@vibelog/core`
  2.0.0 refuses a manifest with `knobs` (its schema is strict) until a core release that this
  change does not publish.

## ADR-039: Pick an element in the preview to scope the controls and the AI

- **Context**: A writer could name a part of the page only in words ("the post title"), and the
  Style panel showed every control at once. The UX research found "select, then act" in v0,
  Bolt, Lovable and Figma Make, and users preferring direct manipulation for local edits. The
  preview frame is sandboxed with an opaque origin, so its runtime cannot read the stylesheets'
  `cssRules`.
- **Decision**:
  - A "Select" toggle in the preview bar sends `vibe:pick`. In pick mode the runtime outlines the
    element under the pointer (a `div[data-vibe-pick]` styled by an adopted sheet) and captures
    the click, so links do not navigate; Esc ends pick mode. A click answers `vibe:picked` with a
    selector path (steps of `tag.class:nth-of-type(n)` from the nearest `id` or `<body>`, without
    the classes when that passes 512 characters; an element too deep even then is not picked), a kind and label read from the platform's markup ("Page title",
    "Heading in a post", "Code block", "Link"…), and the start of its text. The Studio validates
    every field (`readFrameMessage`) and shows them only as text.
  - The Studio parses every stylesheet with the CSS editor's parser (`rules.ts`: selectors,
    at-rule context, `var()` tokens, lines; a nested rule is written out against its parent, `&`
    as `:is(parent)`) and sends `vibe:match {id, target, selectors}`; the
    frame finds the element, keeps it outlined and answers the indexes of the selectors it
    matches, and of those only an ancestor matches, after stripping pseudo-elements and states
    such as `:hover` outside parentheses; inside them a state counts as not active, so
    `a:not(:hover)` matches a link at rest wherever the pointer is. A match waits for the page of the current design on its own route, and is dropped
    when another route loads or the selection is cleared; the selection is matched again after
    each preview update on the same route, and a new route clears it.
  - A card at the top of the Style panel shows the element, the knobs (ADR-038) whose token its
    rules read, links to the base controls it follows (accent, typeface, theme), its rules with a
    link to their line in Source, and "Ask AI about this element". Rules for `*` are left out.
  - A scoped AI request carries `{route, target, label, text, selectors}` (at most 24 of the
    element's own selectors), validated by the API and stored on the generation (jsonb, no
    migration). The request gains a section naming the element and its rules and asking to keep
    the change to it; the system prompt says a selected element limits the request.
  - After every run the AI panel lists what changed, rule by rule (`designChanges`), with changed
    `:root` tokens ("affects the whole design") and changed templates. For a scoped run it matches
    the changed selectors against the element and marks each rule "this element", "a parent" or
    "outside your selection"; `*` rules read "every element", and a selector the frame does not
    match (over its limits) "not checked".
  - Leaving the Studio with unsaved changes asks first (`beforeunload`).
- **Why prompt and check, not enforcement**: a validator cannot tell a needed shared change from a
  stray one, and refusing a run costs the writer more than Undo. The list makes a stray change
  visible.
- **Limits**: no map from elements to Liquid source; `matches()` ignores states such as hover and
  focus, and "a parent" is approximate, since not every property inherits; the selector path can
  stop matching after a structural change (the card then says so); the AI's scope is advisory;
  "What changed" is not shown for a run the page reattached to after a reload. The published
  `@vibelog/core` 2.0.0 has no scope; the app uses the workspace's core.

## ADR-040: Readability checks, with fixes in the Style panel

- **Context**: Only two readability rules existed: `--text` and `--accent` contrast on
  `--background` (a warning in the token check) and the knob floors (ADR-038). Nothing measured
  secondary text, colors on raised areas, literal font sizes, line height, line length or, for a
  Chinese, Japanese or Korean blog, whether the body font stack names a CJK font (the Terminal
  theme's did not). The UX research asked for checks that need no browser, shown as "problems
  found and fixed" with values before and after.
- **Decision**:
  - `readability(stylesheets, language)` in core (`security/readability.ts`) returns issues with a
    code, an English message for the agent, the path, the line where there is one, the measured
    value, what it needs and, where a token value resolves it, a `fix`:
    - `readability.contrast`: `--text` and `--muted` at least 4.5:1 (WCAG 1.4.3), `--accent` at
      least 3:1 (as the Style panel warns), each on `--background` and on `--surface`. Colors are
      read from the first `:root` rule as the panel reads them; translucent or computed colors
      cannot be decided and are skipped. The fix moves the token's lightness, keeping hue and
      saturation, in steps of 0.5% until it reaches the minimum on every background.
    - `readability.font-size`: literal sizes (px, rem, em, %, `clamp()`'s minimum, `x-small` and
      `xx-small`) use the knob floors: 1rem on `html`, `body`, `:root` and `.vibe-post-content`,
      0.75rem elsewhere, em and % taken against 1rem. No fix: Source or the AI.
    - `readability.line-height`: body text (the same four selectors) at least 1.5 (WCAG 1.4.8),
      1.6 for a CJK language; `normal` counts as 1.2. No fix.
    - `readability.line-length`: `--content-width` over the body font size, at about one
      character per em for CJK and two for Latin text: 20–50 CJK characters, 40–100 Latin. WCAG
      1.4.8 (AAA) asks for at most 80 (40 CJK); the bounds are looser because the estimate is
      rough and the column also holds code and images. The fix is the widest (or narrowest) width
      in range, in steps of 0.5rem. A width in `%` is a share of the container, so it is not
      measured.
    - `readability.cjk-font`: for `zh`, `ja` and `ko`, `--font-body` names a known CJK family. The
      fix adds the families for the language (TC for `zh-TW`, `zh-HK`, `zh-Hant`; SC for other
      Chinese; JP; KR), serif or sans by the stack's generic family, before the generic families.
  - The check parses untrusted CSS, so it runs as a render job (`Renderer.readability`, cached by
    workspace hash and language). The contrast warning moved out of `checkDesignTokens` into it.
  - **AI changes only are refused**: `applyTransaction` takes `readability: { language }` for the
    agent's changes (beside `writerText`, ADR-035) and refuses a change whose report has an issue
    the design before it did not have (keyed by code, path, selector, token and background). A
    worse value of an issue the design already had is not refused. The writer's own edits are
    never refused by it. The agent's request lists the design's issues (at most 12), and the
    system prompt says that a change adding one is refused.
  - `GET /api/sessions/:id/readability` answers the report for the session's current design and
    its sequence. A card at the top of the Style panel shows it 300 ms after each new sequence:
    each issue in plain words ("Secondary text on the background: 3.1:1, needs 4.5:1"), "Fix"
    where there is a fix (written to the first `:root` rule like the other controls, so preview,
    undo and save work as usual), "Fix all", and "Open in Source" and "Ask AI" otherwise. With
    no issues: "Readable: no problems found."
  - The report also lists the key of every check it could measure, passing or not. The AI panel
    keeps the report from the start of a run and, when the run ends, lists "Readability fixed"
    for issues whose check still measures a pass (contrast as before → after, the rest as "was X,
    now meets Y"), "No longer measured" for issues gone only because the check can no longer read
    the value (a token set to `color-mix()`, a size through `var()`), and "Still to fix".
  - The Mono stack (and so the Terminal theme) gains `"Noto Sans TC", "PingFang TC"` before
    `monospace`; the Style panel still recognises the old stack as Mono.
- **Why AI only**: the writer decides their own design, and a refused edit while typing would
  stop them; the AI should not make a blog harder to read, and a refusal costs it one more turn.
- **Limits**: no browser rendering, so computed styles, overflow, wide tables and images are not
  checked; only literal values and the first `:root` rule's tokens are read; em is taken against
  1rem; line length is an estimate from average character widths; colors set outside the tokens,
  and colors that are not solid, are not measured. The published `@vibelog/core` 2.0.0 has no
  readability check; the app uses the workspace's core.

## ADR-041: Change summaries read from the files

- **Context**: After an AI run the Studio listed changed selectors and raw tokens (ADR-039), which
  only a reader of CSS can follow, and not at all once the page was reloaded. History showed a
  date, a source (`manual`) and the prompt, not what a version changed. The UX research found that
  explanations written by an AI often describe changes that were never made, and that showing a
  rationale raises trust whether or not it is true.
- **Decision**:
  - `summarize(before, after)` in the Studio client (`summary.ts`) turns the files' difference
    into lines such as "Links and highlights: #075985 → #c2410c", "Post titles in lists: text
    size 1.3rem → 1.6rem" or "Layout: home page changed". Every value is read from the files,
    root tokens written in; nothing comes from the AI's text. A curated theme is named instead of
    the tokens it sets, a slider's token (ADR-038) by its label, and properties are grouped
    ("spacing changed"). Long values, and those with an unknown `var()`, only say "changed".
  - **An element is named only when its selector says what it is**: HTML tags, the platform's
    `.vibe-*` classes and the default design's classes, inside places it also knows ("Links in
    the menu"). Any other class, attribute, sibling or `:not()` shows the selector as written.
    At most 8 lines show, the look first and removed styles last; the rule-by-rule list, with the
    marks of a scoped run, stays under "Show every rule". Edits no line covers (comments, order,
    keyframes, the same value written differently) get one line that says so.
  - Pointing at a line, or focusing it, sends `vibe:highlight {id, selectors, tokens, reveal}`;
    the frame outlines at most 100 visible elements and answers `vibe:highlighted {id, count}`. A
    click scrolls to the first one; with none, the line says "Not on this page". For a token line
    the frame swaps the token for an unused value within one call and keeps only the elements
    whose computed look follows it: a menu link matches `a`, but another rule sets its color.
  - `GET /api/sessions/:id/revisions/:revisionId/files` answers the files a revision changed,
    before and after, with the manifest and the stylesheets. The AI panel reads a reloaded run's
    summary from it, and shows what the AI changed in the current design until a new run starts.
  - History shows three lines per version, read when the version scrolls into view. A version
    whose files equal an older listed one's says "Same design as <date>", by `workspaceHash`: this
    covers a restore without a new column, and a design built again by hand. Restoring already
    adds a version and deletes none.
  - The system prompt asks the agent's closing sentences for the idea behind the design, not a
    list of changes, and to claim nothing that no accepted change did.
  - `rules.ts` reads quoted commas and `&` as text and skips prefixed `@keyframes`; a plain
    declaration in `:root` counts as a changed rule.
- **Limits**: the text describes the CSS as written, so a changed rule may be overridden by
  another; layout files are named, not explained, and have no outline; a known class used for
  something else gets the usual name; "Same design as" looks only at the 50 versions listed. The
  published `@vibelog/core` 2.0.0 has no `revisionFiles`; the app uses the workspace's core.

## ADR-042: Suggestions when a post does not fit the design

- **Context**: A design is made while looking at one or two posts, and another post can break it.
  Measured on the default design at 390 and 1280 pixels wide: a long web address made the whole
  page 160px too wide on a phone and a long code name 492px; a contents list of 45 headings took
  1,383px before the text on a phone and was taller than the screen on desktop; a table of nine
  columns needed 805px in a 720px column; every line of a code block with long lines was cut off.
  The UX research asks for help the writer did not ask for only when something concrete is wrong,
  and never as a change to the live site.
- **Decision**:
  - **Long words are the platform's bug, not a suggestion**: `vibe.css` breaks them in the post's
    text (`overflow-wrap: break-word`) and the contents list (`anywhere`, since `break-word` still
    left the page 127px too wide). A blog gets it with its next publish; a design can override it.
  - `postsToCheck(content)` picks at most five of the newest 300 posts from their HTML: the newest,
    and those with the most headings, the widest table, the longest code lines and the longest
    word. `GET /api/sessions/:id/posts-to-check` answers their paths and titles.
  - The Studio loads each in a hidden, inert frame of the same sandboxed preview, at 390×844 and
    1280×800, and sends `vibe:measure`; the frame answers `vibe:measured` with numbers and the tag
    and classes of the element that sticks out the most. This needs no browser on the server and
    no AI. It starts three seconds after the design last changed, not during an AI run and not in a
    background tab; a newer design stops it. A size the frame never gets is answered with
    `vibe:unmeasured` and left out.
  - Four checks, in this order: the page scrolls sideways (over 4px, either size); the contents
    list takes over 60% of a phone's screen before the text, or follows the reader and is taller
    than a desktop screen; a table scrolls sideways on desktop; at least three code lines and a
    third of all are cut off on desktop. On a phone, scrolling a wide table or code is normal.
  - One bar above the preview shows one suggestion, about the worst post, and never takes focus.
    **A fix is offered only after it worked**: its CSS is put over the page in the hidden frame
    (ADR-034) and measured again; at both sizes the problem has to be gone, the page not wider than
    the screen (also when it was before), and nothing wrong that was not before. "Preview a fix" shows it over the design in that post at that size; "Keep"
    appends it to the design's last stylesheet as an ordinary unsaved edit; "Discard" removes it.
  - When no fix works, "Show me" opens the post and "Ask AI" fills in a prompt with the
    measurement. The prompt names the post's path, not its title.
  - "Not now" hides that check for the blog, in the browser's `localStorage`; "Show dismissed
    suggestions" in the Style panel brings it back.
- **Limits**: a problem in a post that was not picked is missed, and home and tag pages are not
  checked. The thresholds are a choice, not tested with writers. The measurement uses the writer's
  browser and fonts. A contents list that scrolls shows no hint of it on phones, which hide
  scrollbars. The published `@vibelog/core` 2.0.0 has none of this; the app uses the workspace's
  core.

## ADR-043: Colors from a screenshot

- **Context**: Writers may want their blog to feel like a site they know. The UX research warns
  that tools which take a whole site as a reference end up copying it, asks for token values only,
  and notes that the demand is not validated.
- **Decision**:
  - The Style panel takes a picture (pasted, dropped or chosen), not a web address. Fetching an
    address would make the server request what users name, which it never does
    (`docs/v3/security.md`), and would fail on sites that block robots or color their pages with
    scripts.
  - `reference.ts` reads the picture in the browser: nothing is uploaded and no AI looks at it, so
    it costs nothing and gives the same colors each time. The background is the color with the
    largest flat areas, which photos do not have. Text, links and buttons are looked for only in
    16px tiles that are at least 30% background, one color per hue. Tiles surrounded by such
    tiles come first; at an edge, which can be a photo's, only a solid color counts, as a
    button's. The card color is a flat one close to the background.
  - The section shows a small sample and lets the writer pick another color found, or the
    design's own link color. Only "Use these colors" edits the design: the six color tokens and
    `color-scheme`, as one ordinary unsaved edit. Typeface, spacing and layout stay.
  - Text, secondary text and links are made darker or lighter, keeping their hue, until they meet
    the minimums of the readability check (ADR-040) on the page and on cards, and the section says
    what it changed. `readableColor` moved to `design/color.ts`, which has no CSS parser, so the
    client uses the same code as the check.
- **Measured** on 42 screenshots of made-up pages with seven known palettes, at 1x and 2x, with
  and without a large photo: in the 28 PNGs background and text were exact in all, the card color
  in 24 (one palette's card is nearly white) and the link or button color in all 24 that had a
  colored one. In the 14 JPEGs background and text were within a few shades; the link color was
  close in 5 of 6 at 2x, and missed or washed out in all 6 at 1x. Reading took under a second.
  Real sites were not measured.
- **Limits**: a picture that is mostly a photo, or shows a colored browser window around the page,
  can give a wrong background. JPEG blurs thin colored letters. A design without the standard
  color tokens has no Style controls, so not this one either.

## ADR-044: The preview page decides the look

- **Context**: `/@name` asked for a choice before the visitor had seen what they got: three look
  cards, two lines on where the look came from, then the blog. The first card was already the one
  chosen from the notes (ADR-036), and picking another did not change the preview below it, only
  the blog made after a claim. The product owner found it too complicated. The cards followed
  other products (ADR-037) and were never tested with writers.
- **Decision**: what the notes can decide, VibeLog decides. The page has one line, one button
  ("Claim this blog") and the blog in the look its notes suggest. A new blog starts with that same
  look, so what the visitor saw is what they get. Other looks are in the Studio.
  - Removed: the cards, the "Styled from these notes" line, `?look=` on the preview, claim and
    sign-in addresses, the `direction_pick` event, and the posts kept for the cards.
  - `blogs.starting_look` and `profile_previews.sample_posts` stay in the database, unused, so the
    previous version keeps working during a deploy. A later migration drops them.
- **Limits**: a visitor no longer sees before claiming that the look can change; whether that costs
  claims was not measured. A pick made just before the deploy is ignored.

## ADR-045: A quieter Style panel

- **Context**: each feature since ADR-036 added its own section or button. The Style panel had
  seven sections and four random buttons; Paper, Classic and Night appeared both as "Starting
  directions" and as "Theme"; and two places said that nothing was wrong ("Readable: no problems
  found", "Diagnostics (0)").
- **Decision**: show what most writers change, and say something only when there is something to say.
  - **Look** is the five curated themes, once. The one the notes suggest (ADR-036) is marked
    "Suggested" and brings its column width; the others keep the width. It replaces the starting
    directions, "Default look" (Classic is the default) and Theme.
  - One **Shuffle** button replaces "Shuffle all" and the three dice.
  - Accent color, Typeface and Background stay. **More**, closed at first, holds the sliders an AI
    run adds (ADR-038) and colors from a screenshot (ADR-043). Pasting a picture opens it.
  - The readability card shows only problems (ADR-040). Diagnostics is now "Problems", a tab that
    is there while there are some. What was wrong with a change the AI tried and the checks refused
    is not listed: the design never had it. An error in the design as it is, found by the AI's
    `validate`, is listed.
  - `blogDirections`, `applyDirection`, `directionValues` and `themeTraits` leave `@vibelog/core`.
    No published version had them.
- **Limits**: the sliders and the screenshot are harder to find; this was not tested with writers.
  The panel no longer says why a look is suggested.

## ADR-046: The writer's path, start to publish

- **Context**: a walk through the whole path as a new writer found five breaks. On a phone the
  Studio's controls left the preview a strip. Publishing needed Save, the dashboard and another
  button. The dashboard named the design but did not show it. The page after a claim said "Waiting
  to sync…" and linked back to an editor that no longer existed. Files, CSS selectors and "Delete"
  showed before anyone asked for them.
- **Decision**:
  - **Phone**: up to 800px wide the preview has the screen and the controls are a sheet below it.
    A tab opens the sheet and the same tab closes it. The device buttons are hidden there.
  - **Publish in the Studio**: `createStudioApp` takes an optional `publishing` port. The button
    first says what becomes public, articles included, and saves the design if needed. The rules
    are the dashboard's, in one function: a proven HackMD account, the release the writer saw as
    live (`expectedLiveId`), and one operation at a time.
  - **Picture**: the dashboard frames the draft's home page, scaled down. The frame asks
    `/dashboard/preview`, which opens a preview session and redirects to the preview origin, so the
    dashboard does not wait for it. One session is reused for an hour while the draft is the same.
    The app's policy allows itself in `frame-src` for this; app pages still refuse to be framed.
  - **Waiting page**: the three steps of the first sync, then the dashboard by itself.
    `/onboarding` leads there while the sync runs.
  - **Folded away**: the code is the last tab, "Advanced", with one file menu. The CSS of a picked
    element is closed. Without a blog, "Delete account" is only on the account page
    (`/account/agents`), which "Agent access" is now a part of.
  - The Studio uses the application's paper, ink and vermilion.
- **Limits**: the phone layout was checked in Chromium at 390 and 320 pixels, not on real phones.
  Not tested with writers.

## ADR-047: Undo by step, and pages for people when something is missing

- **Context**: Undo before a save asked "Discard the edits that are not saved?" and dropped them
  all, with no Redo, so trying three looks and going one back lost all three. A wrong address, a
  blog that is not published and a broken link on a published blog answered with JSON, though every
  design draws a "not found" page.
- **Decision**:
  - **Undo and Redo** go over the edits since the last save, one at a time and without a question.
    One press of a pointer or key is one step, so a drag of a slider is one; typing makes a step at
    each pause. The steps live in the page and belong to the saved version they started from. With
    no step left, the buttons move between saved versions as before. Saving starts a new list.
    Redo to a saved version is off while there are unsaved edits, which it would drop.
  - **Errors** are a page when the request accepts `text/html` and is not under `/api/`; everything
    else keeps the JSON error. On a published blog a missing address answers with the release's own
    `404.html`, still with status 404. Elsewhere it is a small page with one link and no script;
    on blog addresses its policy allows only the application's stylesheet, font and icon.
  - **Sign-in**: the page after asking for a link names the address and can send the link again.
    The address is kept for 10 minutes in an HttpOnly cookie for `/auth`, not in the URL. Asking
    again within the limits (one a minute, three an hour) stays on the page and says so.
  - **Default design**: links to the next posts are a label above a title, the footer lines up, and
    a post without a table of contents starts below its title. Designs already saved do not change.
  - **Footer**: application pages end with Guide, GitHub and Analytics settings, which no longer
    floats over the page. On phones the signed-in header keeps only Account and Sign out.
- **Limits**: a reload forgets the steps. Error pages are in English, also on blogs in another
  language, except the design's own page.

## ADR-048: The dashboard brings in what changed in HackMD

- **Context**: a writer with a live blog wrote a note in HackMD, then had to open the dashboard,
  press **Sync now**, wait, and press **Publish changes**. Until the sync, the dashboard said that
  everything was live and did not mention the new note.
- **Decision**: when the dashboard opens, and when the writer comes back to its tab, the page asks
  the server to look at HackMD.
  - **The look** is one request for the public list of notes. A sync keeps a SHA-256 of that list
    (id, edit time, title, address, dates, tags and excerpt, not view counts) beside the imported
    source, and only a different list starts a sync, the same one **Sync now** starts. A blog
    without a kept list syncs once.
  - **Limits**: one look a minute for each blog, 10 seconds for HackMD to answer, none while
    another operation runs or after a failed sync. A look that fails changes nothing and shows
    nothing; **Sync now** stays and says what is wrong.
  - **The page** says "checking for changes", "getting your changes" or "up to date" beside the
    HackMD account, and then lists the new and updated notes as before. Its buttons wait during the
    sync. With unsaved edits on the page, it does not look, and never replaces the page under them.
  - **Publishing stays the writer's step.** Nothing goes live by itself.
  - Saving the article list sends which articles it showed, so one that came in meanwhile is not
    left out.
- **Limits**: only an open dashboard looks; nothing runs on a schedule, and the Studio and the
  agent API still show the last sync. A new name or biography on HackMD alone does not start a sync.
  Without JavaScript there is only **Sync now**.

# V3 Phase 0 report: feasibility spike

Phase 0 asked one question: can a restricted Liquid/HTML/CSS design workspace, one shared
renderer and a static publisher replace Presentation IR V2 and the Astro build without losing
output quality, the public URL contract or security? **Yes.** One assumption failed (Pagefind in
an opaque-origin iframe needs CORS), and it has a simple fix. Phase 0 did not touch the
database, the app, deployment or published data.

Code: `packages/engine`. Decisions: [decisions.md](./decisions.md). Inventory:
[inventory.md](./inventory.md). Numbers: [../benchmarks.md](../benchmarks.md).

## Results by plan step

| Step | Result | Evidence |
| --- | --- | --- |
| 0.1 Inventory and ADRs | Done | `docs/v3/inventory.md`, `docs/v3/decisions.md` |
| 0.2 Golden fixtures from V2 | Done: 6 articles (core fixtures plus CJK, code, math, alerts, definition lists, hostile links, raw HTML), syntax CSS, file list, RSS, `llms.txt`, `robots.txt`, Markdown exports | `pnpm --filter @vibelog/engine golden` re-captures them identically |
| 0.3 Content snapshot | Done. Article HTML and syntax CSS match V2 after DOM normalization | `tests/content.test.ts` |
| 0.4 Restricted Liquid | Done. Covers escaping, no `raw`, static partials only, no path traversal, no prototype access, cycles and depth, unknown variables, UTC dates, runaway loops and oversized output | `tests/templates.test.ts` (10 tests) |
| 0.5 HTML and CSS validators | Done. 19 markup attacks rejected, escaped values stay inert, unstable nesting rejected; CSS blocks every resource-loading path, including escapes and custom properties | `tests/render.test.ts`, `tests/css.test.ts` |
| 0.6 Renderer, routes, components, default design | Done. All routes render with no diagnostics; required components enforced | `tests/render.test.ts` |
| 0.7 Publisher | Done. Every V2 page path is produced; `rss.xml`, `robots.txt`, `llms.txt` and Markdown exports are byte-identical to V2; Pagefind index built from the snapshot | `tests/publish.test.ts` |
| 0.8 Preview/production parity | Done. Every route differs only by robots meta and the path prefix | `tests/render.test.ts` |
| 0.9 Pagefind in a sandboxed iframe | Works **only with `Access-Control-Allow-Origin: *`** on the preview host (see below) | `scripts/browser-smoke.ts` |
| 0.10 Benchmarks | Done. Real numbers from one machine | `docs/benchmarks.md` |
| 0.11 This report | Done | |

The browser smoke test (`pnpm --filter @vibelog/engine smoke <site> <paged-site>`) serves the
built sites with a plain static file server and checks these in Chromium:

- home and post pages, with no console errors
- archive pagination
- the non-ASCII tag page
- the 404 page
- RSS and sitemaps parse as XML
- search finds Chinese and English text
- search works in a sandboxed iframe with CORS and fails without it
- posts are readable with JavaScript off

All 10 checks pass. `pnpm check` (format, lint, knip, db check, typecheck, tests) passes.

## Performance (from `docs/benchmarks.md`, one run, 4-core Xeon VM)

- Preview render of one page, design compiled and cached: **p95 under 2 ms** at 10, 100 and
  1,000 posts (main thread, no worker yet). The spec's preview target is p95 < 100 ms. A worker
  round-trip adds overhead not measured here.
- Full publish of 1,000 posts (1,112 routes, feeds, Markdown exports, search): about 2.7 s when
  the content snapshot is reused (a design change), and about 6.5 s including Markdown
  processing. V2's Astro build of the same posts took about 9.8 s.
- The slowest step is Markdown processing: about 3.8 s for 1,000 posts. It runs once per
  content import, not per design change.

## Assumptions that failed or changed

1. **Pagefind in an opaque-origin preview needs CORS.**
   - In `sandbox="allow-scripts"` the frame's origin is `null`. The module script and every
     Pagefind fetch are then cross-origin, even to the host that served the page.
   - Without `Access-Control-Allow-Origin` the search UI never loads. With `*` it works.
   - The preview host must send that header. This is safe because there are no credentials and
     the capability URL is the secret (ADR-009).
2. **Pagefind's UI shows Simplified Chinese for `zh-Hant`.**
   - It picks translations by `lang-region` or `lang`, so `zh-Hant` falls back to `zh`.
   - Fixed: the search component sets `<pagefind-config lang="zh-TW">`.
3. **Search result links in previews lacked the preview prefix.**
   - Fixed: the component sets Pagefind's `base-url`, which preview mode prefixes like any site
     path.
   - This is covered by a unit test; the preview path prefix itself is not yet browser-tested.
4. **Hand-building the Markdown chain was the wrong approach.**
   - Calling `@astrojs/markdown-remark` as a library gives identical output with less code
     (ADR-002).
   - Side effect: V2's renderer fingerprint changes once, so cached V2 renders rebuild once after
     deploy.
   - *Revised in Phase 2*: the engine now assembles the same plugins with unified directly, with
     no Astro dependency and the same output apart from the code block class (ADR-002).
5. **Markdown export body.** V2's `index.md` used Astro's trimmed entry body; V3 trims too, to
   stay byte-identical.

## Known gaps (not in Phase 0 scope or found during it)

- **Hard isolation is not built.**
  - Liquid limits are cooperative, and renders run in the main thread.
  - A runaway-loop test passes through LiquidJS's own limits, but a terminating worker pool is
    Phase 2 (ADR-010). *Built in Phase 2 as a render process pool; see the Phase 2 report.*
- **No favicon.** V2 shipped `favicon.svg`; V3 does not yet. This needs a decision: a platform
  default, or an icon in the design workspace.
- **Pagefind stays at 1.5.2** (the repository's version). Upgrading to 1.6 is a separate change.
- **The default design is a first pass.**
  - It is close to V2's minimal look, responsive, with a skip link and table of contents.
  - It has not been through an accessibility audit; axe-core is Phase 6.
- **Search excerpts can start mid-word in CJK text.** This is Pagefind's excerpt window; the
  impact is cosmetic.

## Recommended adjustments for Phase 1 and later

1. **Phase 1, content storage.**
   - Store the content snapshot in S3 with a manifest and per-post HTML.
   - Cache each post's rendered HTML by `sha256(markdown + pipeline version)`, so a re-import
     only reprocesses changed notes. Markdown processing is the slowest step.
2. **Phase 1, schema.**
   - Make the design workspace tables additive, as planned.
   - Record `engineVersion`, `contentSnapshotId` and `designRevisionId` on releases from the
     start.
3. **Phase 2, workers and caching.**
   - Build the worker pool before any user-written template reaches production.
   - Cache the search index by `searchIndexIdentity`; it takes about 1.2 s at 1,000 posts and
     never depends on the design.
4. **Phase 4, preview host.**
   - Send `Access-Control-Allow-Origin: *` and `X-Robots-Tag: noindex`.
   - Never set cookies on the preview host.
   - Add a browser test of the prefixed preview path, run inside the sandboxed iframe.
5. **Phase 6.** Decide where Chromium runs and how its egress is limited before writing the
   inspection service, as in the plan.
6. **Before Phase 7.** Decide the favicon question (above).

Phase 0 stops here. Phase 1 starts only after review.

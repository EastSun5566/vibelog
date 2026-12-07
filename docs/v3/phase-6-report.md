# V3 Phase 6 report: browser feedback

Phase 6 lets the design agent see its design rendered. A browser inspection loads the writer's
preview in headless Chromium at phone, tablet and desktop widths and checks the rendered pages
(DOM checks and axe-core). It can take screenshots, and it reports problems that static
validation cannot see. The platform runs it when the agent finishes a change that can affect
layout, and gives the agent a bounded chance to repair what it found.

This phase did not touch production data or deployment, and it made no call to a real model
(see "Not done").

Decisions: ADR-024 and ADR-025 in [decisions.md](./decisions.md).

## What was built

- **Engine, inspection** (`packages/engine/src/inspection/`, subpath
  `@vibelog/engine/inspection`):
  - `types.ts`: the `Inspector` port, inputs and results (pages, metrics, diagnostics,
    screenshots, blocked requests, duration); default viewports 390×844, 768×1024 and 1440×900.
  - `checks.ts`: the DOM checks and the axe-core run, as page-side source text.
  - `playwright.ts`: `createPlaywrightInspector`, with these properties:
    - the browser is launched on first use;
    - one context per page;
    - every request is answered from the preview or refused;
    - a dead proxy behind the request handler;
    - bounded concurrency and pages;
    - per-page time limits;
    - abort.
  - `preview/session.ts`: `PreviewService.source(sessionId, userId)` pins a session at its
    current sequence for inspection. It uses the same `serve` path as the writer's preview.
- **Engine, agent** (`packages/engine/src/agent/`):
  - The `inspect_preview` tool (routes ≤ 4, viewports ≤ 3, optional screenshot). The model gets
    a grouped report, and images only if it takes image input.
  - `scope.ts`: `changeScope` (none, style, layout, redesign).
  - Automatic inspection when the agent finishes a layout change or a redesign, with one repair
    turn per inspection while budgets last.
  - Strategies: `single-shot`, `tools`, `tools-and-inspection`.
  - Budgets `maxInspections` (2) and `maxScreenshots` (4).
  - `Generation.metrics` and the `inspection.completed` event.
  - `@vibelog/engine/testing`: `responsiveRepairSteps` (the exit scenario, scripted),
    `lastUserText`, and an `images` option for the scripted model.
- **Studio**:
  - The local host creates a Playwright inspector (`CHROMIUM_PATH`, or Playwright's browser),
    launched on first use and closed with the host.
  - The AI panel shows each browser check with its result, e.g.
    "Checking the pages in a browser: 2 problems found".
- **CI**: installs Chromium (`playwright install --with-deps chromium`) before `pnpm check`, so
  the browser tests run there.
- **Scripts**:
  - `pnpm --filter @vibelog/engine inspection-benchmark`: inspection timings, run (see
    [benchmarks.md](../benchmarks.md)).
  - `pnpm --filter @vibelog/engine strategy-benchmark`: the strategy comparison with a real
    model. Not run.

## Checklist

| Item | Result | Evidence |
| --- | --- | --- |
| Isolated Playwright inspection | Requests answered in-process from the preview; others refused (images get a placeholder) and listed; WebSockets closed; dead proxy; one context per page, closed after use; 2 pages at once; 15 s load limit and 30 s hard limit per page; abort | `tests/inspection.test.ts`: "keeps every request inside the browser" (zero connections to a local server), "stops when aborted and keeps working afterwards" |
| Screenshots | Viewport JPEG, quality 70, bounded per inspection and per generation; only to models with image input | inspection test "takes bounded screenshots"; feedback tests "sends screenshots of a redesign only to a model that takes images", "gives the agent real diagnostics and screenshots through the tool" |
| Desktop/mobile diagnostics | Overflow (naming the elements), clipped text, hidden article, search box or navigation, small text, broken images, several `h1`, console errors, status, search that does not load; each message carries its width | inspection tests: fixed-width overflow at 390/768 but not 1440; low contrast, hidden article, navigation hidden on mobile; broken image and clipped text |
| axe-core | 16 rules; critical/serious → error; inside article and search only contrast | inspection tests; the default design has zero findings on all 7 representative routes × 3 viewports |
| Bounded repair loop | Automatic inspection on finish for layout/redesign scope; one repair turn per inspection; nothing new to inspect → finalize; inspection failures do not fail the run; cancel aborts the inspection | feedback tests: palette change not inspected; layout change inspected once, errors sent back; budget; browser crash; cancel during a hanging inspection |
| Generation budgets | `maxInspections` 2, `maxScreenshots` 4 (2 per inspection), next to tool calls, model turns, tokens, time | feedback tests "stops inspecting at the budget", "runs the explicit tool, with its budget" |
| Model and rendering metrics | `Generation.metrics`: first activity, first preview, duration, validation failures, inspections, inspection time, screenshots, last inspection's errors; `inspection.completed` events | feedback tests |
| Single-shot vs feedback benchmark | Harness written; **not run** (no model key) | `scripts/strategy-benchmark.ts`; see "Not done" |

**Exit criterion**: "Agent can detect and repair a deliberately introduced responsive layout
issue using actual rendered output."

Met in real Chromium, with the agent's reasoning scripted (`responsiveRepairSteps`):

1. The agent changes the post list to two fixed 34rem columns (`max-width: none`) and finishes.
   Static validation accepts it.
2. The platform classifies the change as `layout` and inspects the home page and a post at 390, 768 and
   1440 px. Chromium reports `inspect.horizontal-overflow`. For example: "The page is 1144px
   wide in a 390px viewport, so it scrolls sideways", with the `section.post-list` cards listed
   in the detail. The same problem shows at 768 px, and not at 1440 px.
3. The report goes back to the agent. The scripted step repairs only if the report names
   `inspect.horizontal-overflow` and `section.post-list`; otherwise it says there is nothing to
   fix. It changes the columns to
   `repeat(auto-fit, minmax(min(100%, 22rem), 1fr))`.
4. The second automatic inspection finds no errors, and the run commits one `ai` revision.

The detection and the check of the repair are real rendered output. Whether the repair step
was taken depends on the real report. That a real model reads the report and finds this repair
is not shown (see "Not done").

The engine test "detects and repairs a responsive layout problem it introduced" checks all of
this. The Studio browser test "the agent checks its layout in a browser and repairs what
overflows" shows it in the real panel: activities "Updating…, Checking the pages in a browser:
N problems found, Updating…, Checking the pages in a browser: no problems". The saved preview
also does not scroll sideways at 390 px.

## Tests

- Engine:
  - `tests/inspection.test.ts`: 7 browser tests.
  - `tests/feedback.test.ts`: 12 tests.
    - change scope;
    - inspection strategy, budgets and screenshots, with a stub inspector;
    - single-shot;
    - three real-browser tests: the exit scenario, a sound redesign with nothing to repair, and
      the explicit tool with a real screenshot.

  The engine suite was run three times in a row, all passing each time.
- Studio: all 23 tests pass. The browser test (`pnpm --filter @vibelog/studio smoke`) passes all
  16 checks, including the new repair check. The redesign check now also expects its automatic
  browser check ("no problems").
- A stress loop found a hang (60 aborted inspections at random moments): an abort while
  `newPage` was pending left the call waiting for good. It was fixed (ADR-024). The loop then
  ran 60 times without a hang.

All model output in tests is scripted (pi-ai's faux provider); the browser is real.

## Benchmarks

Real measurements are in [benchmarks.md](../benchmarks.md) under "Browser inspection". The
automatic inspection (6 pages) takes about 1.0 s at p50 (1.1 s with two screenshots). A cold
start with the browser launch takes 1.8 s. All 21 pages take 4.1 s.

## Not done

- **No real model was called; the strategy benchmark (spec §27) was not run.** It needs a
  provider key and approval for billed requests. Run it with:
  ```bash
  VIBELOG_AI_PROVIDER=<provider> VIBELOG_AI_MODEL=<model> pnpm --filter @vibelog/engine strategy-benchmark --repeats 3 --json strategy.json
  ```
  It runs 3 strategies × 4 tasks (style, two layout tasks, redesign) × repeats. Every run's
  final design is checked by the same independent browser inspection. All runs are reported,
  failures included. No numbers are reported until it has run.
- **Production deployment of the browser**: Chromium runs in the local process here. In
  production it needs its own worker (image with Chromium, concurrency per instance) and
  infrastructure-level egress rules (spec §21). That is Phase 7/8, with the generation worker.
- **No independent security review.** The request handling, the dead proxy and the CSP are
  defense in depth, not a reviewed sandbox. DNS lookups (e.g. from `preconnect`) are not
  prevented.
- **Visual checks beyond the DOM**: overlapping elements, text over images, and screenshot
  comparison against the previous design are not checked. Models with image input see
  screenshots of a redesign.
- **The release gate** ("CSS hides the main content") can use `inspect.article-hidden`; it is
  not wired into `publishSite` yet (Phase 7, where the worker has a browser).

## Recommendations for Phase 7

- Run the strategy benchmark with one or two real models before choosing the default strategy
  and budgets for production.
- Put inspection in the generation worker (Chromium in the worker image, egress denied at the
  network level, one browser per instance, 2 pages at once). Add a health check that launches
  it.
- Use the same inspector for the publish gate on the article and search visibility checks.

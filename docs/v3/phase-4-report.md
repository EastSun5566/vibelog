# V3 Phase 4 report: live preview and Studio

Phase 4 adds the Studio: a source editor whose edits show in a live preview on an isolated
origin, without a site build. It did not touch production data or deployment. The Studio runs
locally (`pnpm --filter @vibelog/studio dev`); mounting it in the application is Phase 7.

Decisions: ADR-020 and ADR-021 in [decisions.md](./decisions.md).

## What was built

- **Engine** (`packages/engine/src/preview/`):
  - `createPreviewService`: sessions, edits, navigation, save, undo, redo, restore, history and
    diffs over the existing ports (`DesignStore`, a new `DraftPointer`, a new
    `PreviewSessionStore`, content). It also has `resolve`, which answers one preview URL.
  - Memory adapters for both new ports.
  - `diffWorkspaces`, a line diff per file.
  - The preview runtime script (`/__vibe/preview.js`), added only to preview pages with a base
    path.
  - A per-snapshot Pagefind cache for preview search.
  - `@vibelog/engine/testing`: the synthetic content generator, now shared with the Studio.
- **Studio** (`packages/studio`, new, private):
  - `createPreviewApp`: the preview origin.
  - `createStudioApp`: the Studio page and JSON API.
  - A React and CodeMirror 6 client, bundled with esbuild.
  - A local two-origin host for development and the browser test.

## Checklist

| Item | Result | Evidence |
| --- | --- | --- |
| Preview sessions | A session per writer and blog. It pins the content snapshot and the base revision. It keeps the current workspace (sequence-numbered) and the last 4 states. It has a 2-hour capability token (only its hash stored) and a per-session lock. | `engine/tests/preview.test.ts` (14 tests) |
| Isolated preview origin | Separate host. Sandboxed frame without `allow-same-origin`. CSP header with `sandbox` and `frame-ancestors <studio>`. No cookies, no referrer. | `studio/tests/server.test.ts`; browser checks below |
| Routes rendered on demand | `resolve` renders only the requested route; the renderer caches pages, designs and routes | `engine/tests/preview.test.ts` |
| Iframe updates | An accepted edit moves the frame with `location.replace` to the new sequence; an older sequence answers 410 | browser: "valid CSS edit"; server: 410 test |
| Viewport switching | Desktop (full width), tablet 820 px, mobile 390 px | browser: frame `innerWidth` |
| Navigation | Route field, links inside the preview, Studio back and forward stacks; links leaving the preview are cancelled | browser |
| Source editor | One CodeMirror state per file (Liquid, CSS, JSON and HTML highlighting), its own undo history, 250 ms pause before an edit applies | browser |
| Diagnostics panel | Engine diagnostics with file, line, route and code. Clicking one opens the file at the line. Errors are also marked in the gutter. Invalid text stays in the buffer and is never committed. | browser: "invalid edit" |
| Design history | Save, undo, redo, restore (as a new revision), and diff against the parent (ADR-021) | engine and server tests; browser |
| Preview/production parity | Same renderer and inputs. The documented differences are the runtime script, `noindex` and the path prefix (`tests/render.test.ts`). Screenshots compared at desktop and mobile widths. | browser: 0.000% of pixels differ |

**Exit criterion**: "Manual edits update the preview immediately without a full build."

Met. In the browser test, an edit to `styles/theme.css` appeared in the preview frame 37 ms
(median) after the edit was sent, with 6 posts, and 61 ms with 1,000 posts. Only the shown
route was rendered. The transaction also renders one route of each kind to validate the design.

## Browser test

`pnpm --filter @vibelog/studio smoke` (Chromium; `CHROMIUM_PATH` for a preinstalled browser).
All 13 checks passed:

1. The Studio opens a session; the preview is on the other origin, and its origin is `"null"`.
2. In the frame: `document.cookie` and `localStorage` throw `SecurityError`, and a fetch to the
   Studio API fails. Navigating the top window does nothing, and a link to another site is
   cancelled.
3. A page on another origin cannot frame a preview (`frame-ancestors`).
4. The preview, opened directly, matches the static production build of the same content and
   design. Full-page screenshots of `/` and a long post, 1280 px and 390 px wide: 0.000% of
   pixels differ by more than 16/255 in any channel. The tolerance is 0.1%.
5. A valid CSS edit changes the frame's computed background and marks the session unsaved.
6. An invalid edit (`url(…)` in CSS) shows the error in the panel and the gutter, and the frame
   keeps its design. Undo in the editor clears the state.
7. A design update keeps the reading position.
8. A link clicked in the preview updates the route field. Back and Forward return to it, and the
   Studio page itself never navigates.
9. Viewport buttons resize the frame.
10. Save, diff (the added line), undo, redo and restore change the frame and the history as
    expected.
11. The Studio page logs no errors.
12. Latency with the fixture blog.
13. Latency with 1,000 synthetic posts.

## Performance

One run, 30 samples after 3 warm-up edits, on a 4-core Xeon VM. Details are in
[benchmarks.md](../benchmarks.md#studio-edit-to-visible-preview).

| Target | Measured |
| --- | --- |
| Cached single-page render p95 < 100 ms | 0.020–0.023 ms cache hit; 1.73–2.62 ms rendered in the isolated process (Phase 2 benchmark, unchanged) |
| Valid transaction to visible preview p95 < 300 ms | 41.7–46.1 ms (6 posts), 74.2–74.8 ms (1,000 posts) |
| Latency does not scale with the post count | The page render does not. The transaction's check got 25 ms slower at 1,000 posts, because a tag page lists every post of its tag (see benchmarks). |

The writer waits about 300 ms longer than the transaction time: the editor sends an edit only
after a 250 ms pause in typing.

## Defects found and fixed

- After an editor undo returned a file to its accepted text, the status stayed at "Not applied".
  The client now clears the error state when nothing is left to apply.
- Hardened rather than fixed: a scroll restore sent before images load can fall short, because
  the page is still too short. The runtime now applies the position again on `load`, unless the
  reader has scrolled since. The test failure that prompted this turned out to be the test
  scrolling past the end of the page.
- The transaction's representative tag route was the first tag. It is now the smallest tag, so
  edits are not checked against the biggest tag page.

## Known gaps

- **Not in the application yet.** Phase 7 adds:
  - mounting both apps;
  - a Postgres `PreviewSessionStore` and `DraftPointer` (the memory adapters are for one
    process);
  - the app's sign-in check behind `authenticate`;
  - configuring the preview hostname.
- **No AI panel** (Phase 5) and **no Publish button** (the publish operation is wired in
  Phase 7).
- **The session pins its content snapshot**: new posts imported while the Studio is open appear
  after reopening it.
- **Files**: the editor changes existing files; adding and deleting files is in the API
  (`write` and `delete` changes) but not yet in the UI.
- **Viewports are widths only**: no device emulation, touch or pixel ratio.
- **Bundle size**: the minified client is 767 KB (258 KB gzip), mostly CodeMirror's languages
  and React. It loads only on the Studio page.
- **Parity screenshots** cover `/` and one post. The search page differs only by its Pagefind
  base path and was not compared pixel by pixel.

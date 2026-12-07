# V3 engine benchmarks

Measured by `pnpm --filter @vibelog/engine benchmark` (`packages/engine/scripts/benchmark.ts`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: 2026-12-07
- Node v26.12.1, Pagefind 1.5.2
- CPU: Intel(R) Xeon(R) Processor @ 2.30GHz × 4, memory 16 GiB
- Content: synthetic posts (`src/testing/synthetic.ts`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled `default` workspace
- Renders: preview mode, 200 samples after 20 warm-up renders, design already checked

### Content and full build

| Posts | Routes | Content snapshot (ms) | Re-import, one post changed (ms) | Design compile, cold (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS of the parent (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 23 | 232 | 10 | 25.8 | 857 | 337 / 7 / 237 | 241 |
| 100 | 122 | 616 | 26 | 30.3 | 767 | 257 / 14 / 286 | 246 |
| 1000 | 1112 | 3375 | 150 | 26.9 | 2615 | 1203 / 197 / 971 | 353 |

### Release (publish before upload)

What `publishSite` checks before anything is uploaded: every file hashed for the manifest, every
page parsed again for the document check, links resolved and the design CSS checked.

| Posts | Files | Release size (MiB) | Scan + validate (ms) |
| ---: | ---: | ---: | ---: |
| 10 | 65 | 0.69 | 35 |
| 100 | 346 | 1.66 | 136 |
| 1000 | 3153 | 11.33 | 1045 |

### One page (preview latency)

*Isolated* is the production path: the design's templates run in a sandboxed render process.
*Inline* renders the same page in the calling process, so the difference is the isolation
overhead (IPC and copying the workspace and context). *Cached* is a page cache hit.

| Posts | Render process start + first design check (ms) | Post, isolated p50 / p95 (ms) | Home, isolated p50 / p95 (ms) | Post, inline p50 / p95 (ms) | Post, cached p50 / p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 243 | 1.60 / 2.62 | 1.70 / 2.37 | 1.11 / 1.69 | 0.016 / 0.022 |
| 100 | 257 | 1.36 / 2.12 | 1.53 / 1.98 | 1.06 / 1.88 | 0.016 / 0.023 |
| 1000 | 228 | 1.36 / 1.73 | 1.67 / 2.00 | 1.33 / 1.66 | 0.015 / 0.020 |

## Studio: edit to visible preview

Measured by `pnpm --filter @vibelog/studio smoke` (`packages/studio/scripts/studio-smoke.ts`).
The Studio and the preview run locally on two origins, the editor in headless Chromium.

- Each sample appends one CSS rule to `styles/theme.css` in the editor. The script then waits
  until the preview frame reports the new design (`vibe:page`, sent after the stylesheet loaded)
  and checks the new background color in the frame.
- *Transaction*: from the start of the `changes` request (the browser's resource timing) to that
  report. It covers validating the transaction (compiling the design and rendering one route of
  each kind, ADR-014), the response, the frame's `location.replace`, and rendering and loading
  the page.
- *After typing*: from the input to that report. It adds the Studio's 250 ms pause before it
  sends an edit.
- 30 samples after 3 warm-up edits, on the machine above.

| Posts | Route | Transaction p50 / p95 (ms) | After typing p50 / p95 (ms) |
| ---: | --- | ---: | ---: |
| 6 (fixture) | `/` | 37.1 / 41.7 | 336.1 / 344.0 |
| 6 (fixture) | `/blog/markdown-fidelity/` | 36.2 / 46.1 | 337.9 / 359.2 |
| 1000 | `/` | 60.8 / 74.2 | 362.1 / 378.1 |
| 1000 | `/blog/post-1000/` | 62.3 / 74.8 | 371.4 / 387.6 |

With 1,000 posts the transaction takes about 25 ms longer, at both routes. Profiling the
transaction alone (median of 30, not a separate table) put almost all of it in one
representative route: a tag page lists every post of its tag, about 400 posts per tag in the
synthetic content (render 22.6 ms, against 0.9 ms with 6 posts). The transaction now checks the
smallest tag, which helps real blogs whose tag sizes vary. In the synthetic content every tag is
large, so the numbers above do not show that.

## Browser inspection

Measured by `pnpm --filter @vibelog/engine inspection-benchmark`
(`packages/engine/scripts/inspection-benchmark.ts`).

- Real Chromium (Chrome for Testing 158.0.8127.88, headless) through Playwright 1.61.0, on the
  machine above. The fixture blog (6 posts) and the bundled design. Pages are served in-process
  from the preview (ADR-024).
- At most 2 pages open at once (the default).
- Each page goes through load, fonts, the DOM checks and 16 axe-core rules. The default design
  has no findings.
- 10 samples per row, after a cold start.

Cold start (browser launch and the automatic inspection): 1832 ms.

| Inspection | Pages | Screenshots | p50 / p95 (ms) | Screenshot bytes |
| --- | ---: | ---: | ---: | ---: |
| One page (post, 390 px) | 1 | 0 | 278 / 317 | — |
| Automatic: 2 routes × 3 viewports | 6 | 0 | 1019 / 1106 | — |
| Automatic + 2 screenshots | 6 | 2 | 1123 / 1249 | 110710 |
| Every representative route × 3 viewports (7 routes) | 21 | 0 | 4088 / 4701 | — |

The automatic inspection adds about one second to a layout change or a redesign, and about
1.1 s with screenshots. A generation that is repaired once pays it twice. The two screenshots
are about 108 KiB of JPEG, before base64.

Not measured: the strategy comparison (single-shot, tools, tools and inspection) with a real
model. `scripts/strategy-benchmark.ts` runs it and keeps every run. It needs a provider key and
makes billed requests, so it has not been run.

## Against the current V2 (Astro) build

Same synthetic posts. V2 converts Markdown inside its Astro build, so its time compares with V3's content snapshot plus full build; after a design-only change V3 reuses the snapshot and only the full build runs again. V2 renders in a forked process, so its memory is not comparable and is not reported.

| Posts | V2 Astro build (ms) | V3 snapshot + build (ms) | V3 build, snapshot reused (ms) |
| ---: | ---: | ---: | ---: |
| 10 | 3043 | 1089 | 857 |
| 100 | 2783 | 1383 | 767 |
| 1000 | 9011 | 5990 | 2615 |

## Notes

- *Content snapshot*: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- *Re-import*: the same import again with one post's Markdown changed and a warm post cache (`createContentSnapshot`'s `cache`), so only that post goes through the Markdown pipeline.
- *Full build*: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Render processes run from the TypeScript sources here (Node's type stripping); built code starts slightly faster.
- *Release* files and size include the Pagefind index.
- Not measured here: S3 upload.

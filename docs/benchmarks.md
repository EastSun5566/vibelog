# V3 benchmarks

Every number here comes from a script run on the machine named in its section; rerun the script to
compare, do not edit them by hand. Sections:

- Engine: content, build and render (`packages/engine/scripts/benchmark.ts`)
- Studio: edit to visible preview, in a browser (`packages/studio/scripts/studio-smoke.ts`)
- Browser inspection (`packages/engine/scripts/inspection-benchmark.ts`)
- Application: sync, Studio and publish through the worker and Postgres
  (`packages/app/scripts/benchmark.ts`)

<!-- benchmark:engine -->
## Engine: content, build and render

Measured by `pnpm --filter @vibelog/engine benchmark` (`packages/engine/scripts/benchmark.ts`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: 2026-12-08
- Node v26.12.1, Pagefind 1.5.2
- CPU: Intel(R) Xeon(R) Processor @ 2.30GHz × 4, memory 16 GiB
- Content: synthetic posts (`src/testing/synthetic.ts`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled `default` workspace
- Renders: preview mode, 200 samples after 20 warm-up renders, design already checked

### Content and full build

| Posts | Routes | Content snapshot (ms) | Re-import, one post changed (ms) | Design compile, cold (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS of the parent (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 23 | 237 | 10 | 25.5 | 728 | 246 / 10 / 225 | 241 |
| 100 | 122 | 644 | 21 | 30.9 | 901 | 235 / 97 / 347 | 248 |
| 1000 | 1112 | 3794 | 146 | 34.9 | 4007 | 1387 / 866 / 1519 | 355 |

### Release (publish before upload)

What `publishSite` checks before anything is uploaded: every file hashed for the manifest, every
page parsed again for the document check, links resolved and the design CSS checked.

| Posts | Files | Release size (MiB) | Scan + validate (ms) |
| ---: | ---: | ---: | ---: |
| 10 | 65 | 0.69 | 31 |
| 100 | 346 | 1.66 | 172 |
| 1000 | 3153 | 11.33 | 1185 |

### One page (preview latency)

*Isolated* is the production path: the design's templates run in a sandboxed render process.
*Inline* renders the same page in the calling process, so the difference is the isolation
overhead (IPC and copying the workspace and context). *Cached* is a page cache hit.

| Posts | Render process start + first design check (ms) | Post, isolated p50 / p95 (ms) | Home, isolated p50 / p95 (ms) | Post, inline p50 / p95 (ms) | Post, cached p50 / p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 221 | 1.54 / 2.54 | 1.56 / 1.98 | 1.06 / 1.39 | 0.016 / 0.019 |
| 100 | 215 | 1.61 / 2.49 | 1.58 / 2.16 | 1.03 / 1.62 | 0.015 / 0.020 |
| 1000 | 219 | 1.53 / 2.19 | 1.69 / 2.09 | 1.17 / 1.46 | 0.014 / 0.017 |

### Against the current V2 (Astro) build

Same synthetic posts. V2 converts Markdown inside its Astro build, so its time compares with V3's content snapshot plus full build; after a design-only change V3 reuses the snapshot and only the full build runs again. V2 renders in a forked process, so its memory is not comparable and is not reported.

| Posts | V2 Astro build (ms) | V3 snapshot + build (ms) | V3 build, snapshot reused (ms) |
| ---: | ---: | ---: | ---: |
| 10 | 2138 | 965 | 728 |
| 100 | 2992 | 1545 | 901 |
| 1000 | 11017 | 7800 | 4007 |

### Notes

- *Content snapshot*: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- *Re-import*: the same import again with one post's Markdown changed and a warm post cache (`createContentSnapshot`'s `cache`), so only that post goes through the Markdown pipeline.
- *Full build*: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Render processes run from the TypeScript sources here (Node's type stripping); built code starts slightly faster.
- *Release* files and size include the Pagefind index.
- Not measured here: S3 upload and browser inspection (below).
<!-- /benchmark:engine -->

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

By blog size: `inspection-benchmark --posts N` replaces the fixture with N synthetic posts
(2026-12-08, same machine, 10 samples per row, p50 / p95 in ms):

| Posts | Cold start | One page | Automatic | Automatic + 2 screenshots | Every representative route |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1657 | 266 / 327 | 1028 / 1080 | 1091 / 1156 | 3573 / 4082 |
| 100 | 1559 | 254 / 266 | 968 / 1034 | 1042 / 1099 | 3527 / 3698 |
| 1000 | 1683 | 287 / 298 | 1069 / 1144 | 1141 / 1186 | 4194 / 5255 |

The automatic inspection costs the same at every size: it opens two routes, whatever the blog
holds. Only the inspection of every route grows, because the synthetic tag pages list about
400 posts each at 1,000 posts.

Not measured: the strategy comparison (single-shot, tools, tools and inspection) with a real
model. `scripts/strategy-benchmark.ts` runs it and keeps every run. It needs a provider key and
makes billed requests, so it has not been run.

<!-- benchmark:app -->
## Application: sync, Studio and publish

Measured by `pnpm --filter @vibelog/app benchmark` (`packages/app/scripts/benchmark.ts`), through
the worker's operations and the Studio's Postgres stores, with the production renderer (sandboxed
render processes). Numbers are from one run; rerun the script to compare.

- Date: 2026-12-08, commit 091334d
- Node v26.12.1, PostgreSQL on the same machine, CPU: Intel(R) Xeon(R) Processor @ 2.30GHz × 4, memory 16 GiB
- Content: the same synthetic posts as above, handed to the sync as HackMD notes
- Artifacts: a local directory laid out like the bucket. Writing it stands in for the S3 upload,
  which is not measured here.
- Each size runs in its own process; peak RSS is that process's.

| Posts | Sync (ms) | Re-sync, one post changed (ms) | Studio open (ms) | Preview page, not rendered yet p50 / p95 (ms) | Preview page, cached p50 / p95 (ms) | Edit to new preview p50 / p95 (ms) | Save (ms) | Publish (ms) | Release files / size (MiB) | Peak RSS (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 307 | 75 | 6 | 3.9 / 212.5 | 0.54 / 0.95 | 17.3 / 26.9 | 6 | 128 | 66 / 0.77 | 337 |
| 100 | 906 | 227 | 5 | 2.5 / 6.5 | 0.52 / 1.30 | 18.7 / 25.9 | 6 | 516 | 346 / 1.83 | 346 |
| 1000 | 4978 | 1978 | 4 | 2.8 / 5.5 | 0.43 / 2.11 | 39.4 / 53.0 | 8 | 5216 | 3150 / 12.51 | 454 |

- *Sync*: the whole operation as the worker runs it: reading the notes (from memory here, so no
  HackMD latency), writing the source artifact, the content snapshot (Markdown to HTML for every
  post) and storing it.
- *Studio open*: content, draft design and a new session (the render processes are already
  running, as they are in a web process that has served a request).
- *Preview page, not rendered yet*: `resolve` of a post page the session has not rendered,
  30 different posts (10 with 10 posts). *Cached*: the same page again.
- *Edit to new preview*: one CSS change through `apply` (the transaction: design compiled and one
  route of each kind rendered and checked, the session stored) and the new sequence's home page.
  20 samples after 3 warm-up edits. The Studio's 250 ms typing pause and the
  browser are not included; the Studio section above measures those.
- *Publish*: the operation from claim to live: every route, files, search index, release checks,
  writing the artifact and activating it.
<!-- /benchmark:app -->

## Run-to-run spread and where sync time goes

Measured on 2026-12-08 on the machine above, by rerunning the scripts (`--size 1000` prints one
run as JSON); not written by the scripts.

- **Spread.** Three engine runs at 1,000 posts gave a full build of 3137, 3687 and 4007 ms (the
  previous day's run: 2615 ms). The file-writing stage (197–866 ms) and the search index
  (971–1519 ms) vary most; both write to the local disk. Two application runs at 1,000 posts gave
  a sync of 4978 and 6245 ms and a publish of 5216 and 5304 ms. Treat differences of a third
  between runs as noise on this machine.
- **Sync stages at 1,000 posts** (the worker's `operation_stage` log, one run):

  | Stage | First sync (ms) | Re-sync, one post changed (ms) |
  | --- | ---: | ---: |
  | Read notes (in memory here) | 0 | 0 |
  | Source snapshot (core's builder writes the posts as files) | 852 | 861 |
  | Write the source artifact | 333 | 292 |
  | Content snapshot (Markdown to HTML; the post cache skips unchanged posts on re-sync) | 4611 | 1043 |
  | Commit | 25 | 16 |
  | Whole operation | 6252 | 2600 |

  On a re-sync, two thirds of the time goes to the V2-era source snapshot and its artifact,
  which are kept for the HackMD note cache and as the raw import. Writing the posts once, into
  the content snapshot only, is the obvious saving if large blogs sync often.

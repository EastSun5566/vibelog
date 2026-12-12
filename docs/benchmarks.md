# V3 benchmarks

Every number here comes from a script run on the machine named in its section; rerun the script to
compare, do not edit them by hand. Sections:

- Engine: content, build and render (`packages/core/scripts/benchmark.ts`)
- Studio: edit to visible preview, in a browser (`packages/app/scripts/studio-smoke.ts`)
- Application: sync, Studio and publish through the worker and Postgres
  (`packages/app/scripts/benchmark.ts`)

<!-- benchmark:engine -->

## Engine: content, build and render

Measured by `pnpm --filter @vibelog/core benchmark` (`packages/core/scripts/benchmark.ts`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: 2026-12-08
- Node v26.12.1, Pagefind 1.5.2
- CPU: Intel(R) Xeon(R) Processor @ 2.30GHz × 4, memory 16 GiB
- Content: synthetic posts (`src/testing/synthetic.ts`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled `default` workspace
- Renders: preview mode, 200 samples after 20 warm-up renders, design already checked

### Content and full build

| Posts | Routes | Content snapshot (ms) | Re-import, one post changed (ms) | Design compile, cold (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS of the parent (MiB) |
| ----: | -----: | --------------------: | -------------------------------: | ------------------------: | --------------: | -----------------------------------: | ---------------------------: |
|    10 |     23 |                   237 |                               10 |                      25.5 |             728 |                       246 / 10 / 225 |                          241 |
|   100 |    122 |                   644 |                               21 |                      30.9 |             901 |                       235 / 97 / 347 |                          248 |
|  1000 |   1112 |                  3794 |                              146 |                      34.9 |            4007 |                    1387 / 866 / 1519 |                          355 |

### Release (publish before upload)

What `publishSite` checks before anything is uploaded: every file hashed for the manifest, every
page parsed again for the document check, links resolved and the design CSS checked.

| Posts | Files | Release size (MiB) | Scan + validate (ms) |
| ----: | ----: | -----------------: | -------------------: |
|    10 |    65 |               0.69 |                   31 |
|   100 |   346 |               1.66 |                  172 |
|  1000 |  3153 |              11.33 |                 1185 |

### One page (preview latency)

_Isolated_ is the production path: the design's templates run in a sandboxed render process.
_Inline_ renders the same page in the calling process, so the difference is the isolation
overhead (IPC and copying the workspace and context). _Cached_ is a page cache hit.

| Posts | Render process start + first design check (ms) | Post, isolated p50 / p95 (ms) | Home, isolated p50 / p95 (ms) | Post, inline p50 / p95 (ms) | Post, cached p50 / p95 (ms) |
| ----: | ---------------------------------------------: | ----------------------------: | ----------------------------: | --------------------------: | --------------------------: |
|    10 |                                            221 |                   1.54 / 2.54 |                   1.56 / 1.98 |                 1.06 / 1.39 |               0.016 / 0.019 |
|   100 |                                            215 |                   1.61 / 2.49 |                   1.58 / 2.16 |                 1.03 / 1.62 |               0.015 / 0.020 |
|  1000 |                                            219 |                   1.53 / 2.19 |                   1.69 / 2.09 |                 1.17 / 1.46 |               0.014 / 0.017 |

### Notes

- _Content snapshot_: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- _Re-import_: the same import again with one post's Markdown changed and a warm post cache (`createContentSnapshot`'s `cache`), so only that post goes through the Markdown pipeline.
- _Full build_: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Render processes run from the TypeScript sources here (Node's type stripping); built code starts slightly faster.
- _Release_ files and size include the Pagefind index.
- Not measured here: S3 upload.

<!-- /benchmark:engine -->

## Studio: edit to visible preview

Measured by `pnpm --filter @vibelog/app studio:smoke` (`packages/app/scripts/studio-smoke.ts`).
The Studio and the preview run locally on two origins, the editor in headless Chromium.

- Each sample appends one CSS rule to `styles/theme.css` in the editor. The script then waits
  until the preview frame reports the new design (`vibe:page`, sent after the stylesheet loaded)
  and checks the new background color in the frame.
- _Transaction_: from the start of the `changes` request (the browser's resource timing) to that
  report. It covers validating the transaction (compiling the design and rendering one route of
  each kind, ADR-014), the response, the frame's `location.replace`, and rendering and loading
  the page.
- _After typing_: from the input to that report. It adds the Studio's 250 ms pause before it
  sends an edit.
- 30 samples after 3 warm-up edits, on the machine above.

|       Posts | Route                      | Transaction p50 / p95 (ms) | After typing p50 / p95 (ms) |
| ----------: | -------------------------- | -------------------------: | --------------------------: |
| 6 (fixture) | `/`                        |                37.1 / 41.7 |               336.1 / 344.0 |
| 6 (fixture) | `/blog/markdown-fidelity/` |                36.2 / 46.1 |               337.9 / 359.2 |
|        1000 | `/`                        |                60.8 / 74.2 |               362.1 / 378.1 |
|        1000 | `/blog/post-1000/`         |                62.3 / 74.8 |               371.4 / 387.6 |

With 1,000 posts the transaction takes about 25 ms longer, at both routes. Profiling the
transaction alone (median of 30, not a separate table) put almost all of it in one
representative route: a tag page lists every post of its tag, about 400 posts per tag in the
synthetic content (render 22.6 ms, against 0.9 ms with 6 posts). The transaction now checks the
smallest tag, which helps real blogs whose tag sizes vary. In the synthetic content every tag is
large, so the numbers above do not show that.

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
| ----: | --------: | -----------------------------: | ---------------: | --------------------------------------------: | ----------------------------------: | ---------------------------------: | --------: | -----------: | -------------------------: | -------------: |
|    10 |       307 |                             75 |                6 |                                   3.9 / 212.5 |                         0.54 / 0.95 |                        17.3 / 26.9 |         6 |          128 |                  66 / 0.77 |            337 |
|   100 |       906 |                            227 |                5 |                                     2.5 / 6.5 |                         0.52 / 1.30 |                        18.7 / 25.9 |         6 |          516 |                 346 / 1.83 |            346 |
|  1000 |      4978 |                           1978 |                4 |                                     2.8 / 5.5 |                         0.43 / 2.11 |                        39.4 / 53.0 |         8 |         5216 |               3150 / 12.51 |            454 |

- _Sync_: the whole operation as the worker runs it: reading the notes (from memory here, so no
  HackMD latency), writing the source artifact, the content snapshot (Markdown to HTML for every
  post) and storing it.
- _Studio open_: content, draft design and a new session (the render processes are already
  running, as they are in a web process that has served a request).
- _Preview page, not rendered yet_: `resolve` of a post page the session has not rendered,
  30 different posts (10 with 10 posts). _Cached_: the same page again.
- _Edit to new preview_: one CSS change through `apply` (the transaction: design compiled and one
  route of each kind rendered and checked, the session stored) and the new sequence's home page.
  20 samples after 3 warm-up edits. The Studio's 250 ms typing pause and the
  browser are not included; the Studio section above measures those.
- _Publish_: the operation from claim to live: every route, files, search index, release checks,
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

  | Stage                                                                                | First sync (ms) | Re-sync, one post changed (ms) |
  | ------------------------------------------------------------------------------------ | --------------: | -----------------------------: |
  | Read notes (in memory here)                                                          |               0 |                              0 |
  | Source snapshot (core's builder writes the posts as files)                           |             852 |                            861 |
  | Write the source artifact                                                            |             333 |                            292 |
  | Content snapshot (Markdown to HTML; the post cache skips unchanged posts on re-sync) |            4611 |                           1043 |
  | Commit                                                                               |              25 |                             16 |
  | Whole operation                                                                      |            6252 |                           2600 |

  On a re-sync, two thirds of the time goes to the V2-era source snapshot and its artifact,
  which are kept for the HackMD note cache and as the raw import. Writing the posts once, into
  the content snapshot only, is the obvious saving if large blogs sync often.

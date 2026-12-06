# V3 engine benchmarks

Measured by `pnpm --filter @vibelog/engine benchmark` (`packages/engine/scripts/benchmark.ts`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: 2026-12-06
- Node v26.12.1, Pagefind 1.5.2
- CPU: Intel(R) Xeon(R) Processor @ 2.30GHz × 4, memory 16 GiB
- Content: synthetic posts (`scripts/synthetic.ts`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled `default` workspace
- Renders: preview mode, 200 samples after 20 warm-up renders, design already checked

### Content and full build

| Posts | Routes | Content snapshot (ms) | Design compile, cold (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS of the parent (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 23 | 218 | 24.4 | 674 | 224 / 9 / 217 | 235 |
| 100 | 122 | 588 | 24.7 | 813 | 278 / 21 / 292 | 241 |
| 1000 | 1112 | 3446 | 26.1 | 2642 | 1276 / 164 / 985 | 322 |

### One page (preview latency)

*Isolated* is the production path: the design's templates run in a sandboxed render process.
*Inline* renders the same page in the calling process, so the difference is the isolation
overhead (IPC and copying the workspace and context). *Cached* is a page cache hit.

| Posts | Render process start + first design check (ms) | Post, isolated p50 / p95 (ms) | Home, isolated p50 / p95 (ms) | Post, inline p50 / p95 (ms) | Post, cached p50 / p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 215 | 1.48 / 1.93 | 1.52 / 2.11 | 0.99 / 1.30 | 0.020 / 0.024 |
| 100 | 220 | 1.39 / 2.09 | 1.59 / 2.15 | 1.07 / 1.74 | 0.015 / 0.019 |
| 1000 | 230 | 1.59 / 1.95 | 1.52 / 1.75 | 1.13 / 1.76 | 0.015 / 0.022 |

## Against the current V2 (Astro) build

Same synthetic posts. V2 converts Markdown inside its Astro build, so its time compares with V3's content snapshot plus full build; after a design-only change V3 reuses the snapshot and only the full build runs again. V2 renders in a forked process, so its memory is not comparable and is not reported.

| Posts | V2 Astro build (ms) | V3 snapshot + build (ms) | V3 build, snapshot reused (ms) |
| ---: | ---: | ---: | ---: |
| 10 | 2670 | 892 | 674 |
| 100 | 2720 | 1401 | 813 |
| 1000 | 9148 | 6089 | 2642 |

## Notes

- *Content snapshot*: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- *Full build*: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Render processes run from the TypeScript sources here (Node's type stripping); built code starts slightly faster.
- Not measured here: S3 upload and browser inspection.

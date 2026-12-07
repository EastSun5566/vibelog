# V3 engine benchmarks

Measured by `pnpm --filter @vibelog/engine benchmark` (`packages/engine/scripts/benchmark.ts`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: 2026-12-07
- Node v26.12.1, Pagefind 1.5.2
- CPU: Intel(R) Xeon(R) Processor @ 2.30GHz × 4, memory 16 GiB
- Content: synthetic posts (`scripts/synthetic.ts`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled `default` workspace
- Renders: preview mode, 200 samples after 20 warm-up renders, design already checked

### Content and full build

| Posts | Routes | Content snapshot (ms) | Re-import, one post changed (ms) | Design compile, cold (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS of the parent (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 23 | 208 | 8 | 26.3 | 690 | 257 / 8 / 212 | 238 |
| 100 | 122 | 555 | 19 | 30.7 | 790 | 239 / 26 / 305 | 243 |
| 1000 | 1112 | 3589 | 141 | 23.7 | 2538 | 1167 / 149 / 989 | 341 |

### One page (preview latency)

*Isolated* is the production path: the design's templates run in a sandboxed render process.
*Inline* renders the same page in the calling process, so the difference is the isolation
overhead (IPC and copying the workspace and context). *Cached* is a page cache hit.

| Posts | Render process start + first design check (ms) | Post, isolated p50 / p95 (ms) | Home, isolated p50 / p95 (ms) | Post, inline p50 / p95 (ms) | Post, cached p50 / p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 200 | 1.30 / 1.86 | 1.51 / 1.99 | 0.95 / 1.59 | 0.019 / 0.024 |
| 100 | 247 | 1.37 / 1.80 | 1.52 / 2.06 | 0.94 / 1.23 | 0.025 / 0.062 |
| 1000 | 240 | 1.45 / 2.04 | 1.71 / 2.01 | 1.01 / 1.27 | 0.015 / 0.019 |

## Against the current V2 (Astro) build

Same synthetic posts. V2 converts Markdown inside its Astro build, so its time compares with V3's content snapshot plus full build; after a design-only change V3 reuses the snapshot and only the full build runs again. V2 renders in a forked process, so its memory is not comparable and is not reported.

| Posts | V2 Astro build (ms) | V3 snapshot + build (ms) | V3 build, snapshot reused (ms) |
| ---: | ---: | ---: | ---: |
| 10 | 2288 | 898 | 690 |
| 100 | 2661 | 1345 | 790 |
| 1000 | 10944 | 6127 | 2538 |

## Notes

- *Content snapshot*: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- *Re-import*: the same import again with one post's Markdown changed and a warm post cache (`createContentSnapshot`'s `cache`), so only that post goes through the Markdown pipeline.
- *Full build*: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Render processes run from the TypeScript sources here (Node's type stripping); built code starts slightly faster.
- Not measured here: S3 upload and browser inspection.

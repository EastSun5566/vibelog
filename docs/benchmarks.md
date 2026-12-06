# V3 engine benchmarks

Measured by `pnpm --filter @vibelog/engine benchmark` (`packages/engine/scripts/benchmark.ts`).
Numbers are from one run on the machine below; rerun the script to compare, do not edit them by hand.

- Date: 2026-12-06
- Node v26.12.1, Pagefind 1.5.2
- CPU: Intel(R) Xeon(R) Processor @ 2.30GHz × 4, memory 16 GiB
- Content: synthetic posts (`scripts/synthetic.ts`): CJK and English prose, 8 headings, a code block, a task list, math in every fifth post
- Design: bundled `default` workspace
- Page renders run in the main thread (no worker isolation yet), preview mode, design compile cached; 200 samples after 20 warm-up renders

| Posts | Routes | Content snapshot (ms) | Design compile, cold (ms) | Post render p50 / p95 (ms) | Home render p50 / p95 (ms) | Full build (ms) | of which pages / files / search (ms) | Peak RSS (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 23 | 259 | 24.4 | 1.17 / 1.69 | 1.32 / 1.78 | 255 | 21 / 6 / 228 | 243 |
| 100 | 122 | 633 | 24.2 | 1.17 / 1.85 | 1.33 / 1.72 | 512 | 124 / 57 / 331 | 248 |
| 1000 | 1112 | 3770 | 23.1 | 1.34 / 1.92 | 1.54 / 1.94 | 2706 | 1259 / 283 / 1164 | 344 |

## Against the current V2 (Astro) build

Same synthetic posts. V2 converts Markdown inside its Astro build, so its time compares with V3's content snapshot plus full build; after a design-only change V3 reuses the snapshot and only the full build runs again. V2 renders in a forked process, so its memory is not comparable and is not reported.

| Posts | V2 Astro build (ms) | V3 snapshot + build (ms) | V3 build, snapshot reused (ms) |
| ---: | ---: | ---: | ---: |
| 10 | 2256 | 514 | 255 |
| 100 | 3017 | 1145 | 512 |
| 1000 | 9847 | 6477 | 2706 |

## Notes

- *Content snapshot*: Markdown to HTML (Shiki, KaTeX, HackMD syntax), text, headings and tags for every post. Done once per content import, not per render.
- *Full build*: every route, feeds, sitemaps, Markdown exports, files written to a local temp directory, and the Pagefind index.
- Not measured here: worker-thread isolation overhead, S3 upload, and browser inspection.

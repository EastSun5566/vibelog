# V3 Phase 2 report: renderer

Phase 2 makes the renderer safe to run on designs that an AI or a user wrote, and fast enough
for live previews. It did not touch the database, the app, deployment or published data.

Code: `packages/engine/src/renderer`. Decisions: ADR-010, ADR-012 and ADR-013 in
[decisions.md](./decisions.md). Numbers: [../benchmarks.md](../benchmarks.md).

## Checklist

| Item | Result | Evidence |
| --- | --- | --- |
| Route manifest, restricted templates, layout and partials, trusted components, HTML and CSS validation | Built in Phase 0, unchanged apart from diagnostics | `tests/render.test.ts`, `tests/templates.test.ts`, `tests/css.test.ts` |
| Isolated render workers | Built as a pool of sandboxed child processes, not worker threads (below) | `tests/isolation.test.ts` |
| Renderer caching | Per-renderer caches of checked designs, route manifests and pages; parsed templates cached in each render process | `tests/isolation.test.ts` (`renderer`) |
| Render diagnostics | File, line, column, route and the offending tag; errors in partials point at the partial | `tests/isolation.test.ts` |
| Resource policies | A fixed Content-Security-Policy on every page, enforced by the final document check | `tests/render.test.ts`, `scripts/browser-smoke.ts` |

The public API changed: `createRenderer()` returns `compile`, `routes`, `renderPage`, `stats` and
`close`. `buildSite` takes an optional renderer. The bare `compileDesign` and `renderPage`
exports are gone, because nothing outside the engine should run design code in-process.

## What changed from the plan

1. **Processes instead of `worker_threads`.**
   - On Node 26.12.1, worker heap limits (`resourceLimits`) are not enforced: a worker limited
     to 32 MiB grew to 4.9 GB.
   - A child process with `--max-old-space-size` is stopped at its limit. It also gets Node's
     permission model: in a test, reading the repository's files, writing, network, child
     processes, environment variables and `new Function` were all refused.
   - The processes are long-lived. Startup is about 0.2 s, once per process.
2. **The sandbox is a second layer, not the boundary.**
   - Designs are Liquid, interpreted by LiquidJS; they never run JavaScript.
   - Node documents its permission model as a "seat belt" without guarantees against malicious
     code.
   - Before user-written designs reach production, run the render processes behind an OS
     boundary as well (a container or service without credentials or network).
3. **`data:` images are allowed by the CSP.** Pagefind's own stylesheet needs them; designs and
   posts cannot produce them.

## Performance (one run on 2026-12-06, 4-core Xeon VM; later runs are in `docs/benchmarks.md`)

| Posts | Post page, isolated p50 / p95 | Same page in-process p50 / p95 | Page cache hit p95 |
| ---: | ---: | ---: | ---: |
| 10 | 1.48 / 1.93 ms | 0.99 / 1.30 ms | 0.024 ms |
| 100 | 1.39 / 2.09 ms | 1.07 / 1.74 ms | 0.019 ms |
| 1,000 | 1.59 / 1.95 ms | 1.13 / 1.76 ms | 0.022 ms |

- Isolation adds about 0.4 to 0.5 ms per render at p50. The spec's preview target is p95 under
  100 ms.
- A full build of 1,000 posts, with pages rendered in two render processes, took 2.6 s. V2's
  Astro build of the same posts took 9.1 s.

## Known gaps

- **Every render job sends the whole workspace to the process** (up to 512 KiB). This is cheap
  for the bundled design. If large workspaces show up in the numbers, send the files only when a
  process has not seen that workspace hash.
- **No OS-level sandbox yet** (point 2 above).
- **The CSP is a `<meta>`.** `frame-ancestors` and violation reports need response headers at
  the edge.
- **Favicon**: still undecided (Phase 0 report).

Phase 2 stops here.

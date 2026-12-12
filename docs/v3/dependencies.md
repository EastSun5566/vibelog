# V3 dependency review (Phase 8)

Reviewed on 2026-12-08 with `pnpm audit` and `pnpm licenses list --prod` over the published and
deployed packages (`core`, `cli`, `engine`, `studio`, `app`). Rerun both before a release; this
records one point in time.

## Advisories

Before this review: 36 advisories (21 high, 13 moderate, 2 low, 0 critical). After: 28
(21 high, 7 moderate, 0 critical).

Fixed in this review:

| Package                                | Was     | Now                  | Where it runs                          | Advisories                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | ------- | -------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hono`                                 | 4.13.13 | 4.13.23 (`^4.13.16`) | web and worker (app, Studio, preview)  | Path forwarding past middleware in `mount()`, wildcard middleware skipped by `RegExpRouter` for some route sets, `csrf()` not checking hyperlink-auditing requests, `validator('form')` skipping multipart bodies, `css` helper escaping. The app uses none of `mount`, `csrf`, `validator('form')` or `css`, but every request goes through the router. |
| `@hono/node-server`                    | 1.19.15 | 1.19.19 (`^1.19.18`) | web and worker                         | A backslash in the request path parsed as a path separator.                                                                                                                                                                                                                                                                                              |
| `fast-xml-parser` (workspace override) | 5.10.1  | 5.12.1               | `@astrojs/rss` in core's V2 build path | Quadratic-time parsing (two advisories).                                                                                                                                                                                                                                                                                                                 |

Remaining, with the reason they stay:

- `@hono/node-server` < 2.1.3: `serveStatic` decodes the path twice. Neither the app nor the
  Studio imports `serveStatic` (they use `serve` and `conninfo` only); the fix needs the 2.x major.
- `tar` < 8, `glob`, `minimatch` (21 high, 6 moderate): only in `@pulumi/pulumi`'s npm toolchain
  under `packages/infra`, which runs in the deployment workflow on the repository's own files.
  They are not in the web or worker image. The fixes need majors that Pulumi has not adopted; a
  forced override could break `pulumi up`, so they wait for a Pulumi release.

## Licenses (production dependencies)

| License                                            |                                      Packages |
| -------------------------------------------------- | --------------------------------------------: |
| MIT                                                |                                           430 |
| Apache-2.0                                         |                                            51 |
| ISC                                                |                                            18 |
| BSD-3-Clause                                       |                                            17 |
| BSD-2-Clause                                       |                                             9 |
| MPL-2.0                                            | 3 (`axe-core`, `lightningcss` and its binary) |
| BlueOak-1.0.0                                      |                                             3 |
| LGPL-3.0-or-later                                  |            1 (`@img/sharp-libvips-linux-x64`) |
| MIT OR Apache-2.0, Unlicense, CC0-1.0, MIT-0, 0BSD |                                        1 each |

No GPL or AGPL dependency. The copyleft licenses are weak and used unmodified: MPL-2.0 covers
changes to those files only, and libvips is a separately loaded shared library, which LGPL
allows. `@vibelog/core` already ships third-party notices for the code it bundles
(`dist/THIRD_PARTY_NOTICES.txt`). This is an engineering review, not legal advice.

## New runtime dependencies in V3

The engine adds `liquidjs`, `parse5`, `css-tree`, `pagefind`, the unified/remark/rehype
pipeline with `shiki`, and `@earendil-works/pi-ai` for the design agent's model calls. The
Studio adds `hono`; its React client is bundled at build time
and is not a runtime dependency. The supply-chain
settings in `pnpm-workspace.yaml` (`strictDepBuilds`, an explicit `allowBuilds` list) apply to
all of them.

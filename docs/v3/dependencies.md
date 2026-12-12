# Dependencies

Checked on 2026-12-12 with `pnpm audit --prod` and `pnpm licenses list --prod -r`. Both describe
one point in time; run them again before a release.

## Runtime dependencies

- `@vibelog/core`: `liquidjs`, `parse5`, `css-tree`, `pagefind`, the unified/remark/rehype
  pipeline with `shiki` and `rehype-pele`, and `@earendil-works/pi-ai` for the design
  agent's model calls. KaTeX is bundled into `dist` at build time (`scripts/build-math.mjs`).
- `@vibelog/app`: `hono` with `@hono/node-server` and `@hono/zod-openapi`, Drizzle with `pg`,
  the AWS S3 client, Better Auth, Resend, Google Cloud Tasks and `zip-stream`. The Studio client
  (React, CodeMirror) is bundled at build time and is not a runtime dependency.
- The supply-chain settings in `pnpm-workspace.yaml` (`strictDepBuilds`, an explicit
  `allowBuilds` list) apply to all of them.

## Open advisories

30 (21 high, 8 moderate, 1 low, 0 critical):

- `tar`, `glob`, `minimatch` (21 high, 6 moderate): only in `@pulumi/pulumi`'s npm toolchain in
  `packages/infra`, which runs in the deployment workflow on the repository's own files. Not in
  the web or worker image. The fixes need majors Pulumi has not adopted; forcing them could break
  `pulumi up`.
- `@hono/node-server` < 2.1.3 (moderate): `serveStatic` decodes the path twice. The app does not
  use `serveStatic`; the fix needs the 2.x major.
- `protobufjs` ≤ 7.6.5 (1 moderate, 1 low): through `@google/genai`, a provider SDK inside
  `pi-ai`. Fixed in 7.6.6, not yet taken.

## Licenses (production dependencies)

| License                                                                      | Packages |
| ---------------------------------------------------------------------------- | -------: |
| MIT                                                                          |      337 |
| Apache-2.0                                                                   |       80 |
| ISC                                                                          |       68 |
| BSD-3-Clause                                                                 |       15 |
| BlueOak-1.0.0                                                                |       11 |
| BSD-2-Clause                                                                 |        5 |
| CC0-1.0                                                                      |        2 |
| Unlicense, Python-2.0, MIT-0, MIT OR Apache-2.0, CC-BY-3.0, 0BSD, BSD+Apache |   1 each |

No GPL, LGPL, AGPL or MPL dependency. One package reports no license: `@pulumi/neon`, the
locally generated Pulumi SDK in `packages/infra/sdks/neon`. `@vibelog/core` ships notices for
the code it bundles (`dist/THIRD_PARTY_NOTICES.txt`). This is an engineering review, not legal
advice.

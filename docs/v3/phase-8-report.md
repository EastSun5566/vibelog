# V3 Phase 8 report: production hardening

Phase 8 tests V3 the way production will stress it, fixes what those tests found, measures the
application at 10, 100 and 1,000 posts, reviews the dependencies, and writes down how to deploy
it. It deployed nothing, changed no production data and published no package. **V3 has not had
an independent security review.**

## What was done

| Spec item                   | Result                                                                                                                                                                                                                                                                        | Where                                                                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Security regression testing | The 12 mandatory categories in two suites: the engine through its process-isolated renderer (125 tests), and two writers on one app and database                                                                                                                              | `packages/engine/tests/security-regression.test.ts`, `packages/app/tests/security.integration.test.ts`, [security.md](./security.md) |
| Multi-tenant isolation      | Another writer's Studio session, generation, preview URL, publish, restore, dashboard and Studio blog selection all refused without leaking content                                                                                                                           | `security.integration.test.ts`                                                                                                       |
| Concurrent sessions         | Two web processes saving one draft: exactly one wins, the other gets `draft-changed` and can save again on the new draft. Five racing publish requests queue one operation                                                                                                    | `recovery.integration.test.ts`                                                                                                       |
| Crash recovery              | A publish worker stalled mid-upload loses its lease, another finishes the publish, and the stalled one cannot go live or change the outcome. A generation worker that is slow, not dead, is marked interrupted by another and stops without touching the record, log or draft | `recovery.integration.test.ts`, engine `agent.test.ts`                                                                               |
| Artifact cleanup            | After cleanup every stored artifact has a record, every ready record has its files, nothing is left pending, and the live site still serves                                                                                                                                   | `recovery.integration.test.ts`                                                                                                       |
| Large blog                  | 1,000 posts plus one note nested 1,000 levels deep: sync, Studio preview of the first and last post, publish with every post page, the sitemap listing every post and a search index                                                                                          | `large-blog.integration.test.ts`                                                                                                     |
| Performance benchmarks      | Engine, Studio, inspection and the application path at 10, 100 and 1,000 posts, with the measured spread between runs                                                                                                                                                         | [docs/benchmarks.md](../benchmarks.md)                                                                                               |
| Dependency security review  | `pnpm audit`, upgrades, what remains and why, licenses                                                                                                                                                                                                                        | [dependencies.md](./dependencies.md)                                                                                                 |
| Deployment smoke            | The built web and worker (`dist`) against PostgreSQL, filesystem artifacts and the fixtures, through the browser suite                                                                                                                                                        | Docker-free e2e, 6 of 6 (below)                                                                                                      |
| Operational runbook         | V3 cutover in a maintenance window, configuration, rollback limits, capacity                                                                                                                                                                                                  | `packages/infra/RUNBOOK.md` "V3 engine cutover"                                                                                      |
| Staging release             | **Not done.** There is no staging stack; the runbook lists what one needs. Creating it needs accounts, credentials and approval                                                                                                                                               | `RUNBOOK.md` "Staging release"                                                                                                       |

## Found and fixed

| Problem                                                                                                                                                                                                                            | How it was found                 | Fix                                                                                                                                   | Commit     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 5,000 nested elements in design markup overflowed the validator's stack: an internal error, not a diagnostic                                                                                                                       | Engine security suite            | Depth checked first without recursion: `html.too-deep` (limit 256)                                                                    | `87aaff3`  |
| Deeply nested notes stalled or failed the engine's import (400 list levels: 1.4 s, 800: 7.9 s; about 3,000 quotes overflow the stack)                                                                                              | Engine security suite            | Structure limits (64 levels, a run of 512 identical delimiters); past them a note is shown as escaped text                            | `87aaff3`  |
| The same notes still stalled the **sync** before the import: core's sanitizer and description parse each whole note (2,000 levels: more than five minutes)                                                                         | Large-blog test                  | The limits moved into core and guard both; the engine uses them from there                                                            | `2952ba3`  |
| A generation worker that lost its lease kept calling its model and appending events after another worker had ended the run. The record was safe (a terminal record is never overwritten), but the log grew past its terminal event | Recovery test                    | A run stops when its generation ended elsewhere; both generation stores refuse events after the terminal one (`GenerationEndedError`) | `1965ee8`  |
| The structure limits missed nesting written on one line (`- - - … x`, `> - > - … x`) and alternating delimiters (`*_*_…`): a 16 KB note blocked core's sanitizer for 12 s, then overflowed the stack                               | PR review                        | Every marker on a line counts, as does indentation inside quotes; at most 4,096 formatting characters in one paragraph                | review fix |
| A stale copy of a running generation could be written over the record another worker had ended, taking it back to `running`                                                                                                        | PR review                        | Both generation stores ignore a queued or running copy once the generation has ended                                                  | review fix |
| CI's `check` job failed lint: the Studio's types were not built before lint and typecheck                                                                                                                                          | PR CI                            | `lint`, `typecheck` and `test` build the Studio first                                                                                 | `565c7ab`  |
| CI's core pack smoke expected two exports; core has had four since the Markdown pipeline was shared                                                                                                                                | PR CI (reached once lint passed) | The smoke expects four and loads the two new ones from the tarball                                                                    | `091334d`  |
| `hono` and `@hono/node-server` advisories on the request path; a vulnerable `fast-xml-parser` pinned by an override                                                                                                                | `pnpm audit`                     | Upgraded (see dependencies.md)                                                                                                        | `33c1700`  |
| Running the engine benchmark would have erased the Studio and inspection sections of `docs/benchmarks.md`                                                                                                                          | Reading the script               | Each script replaces only its own marked section                                                                                      | `77e8d84`  |

## Performance in brief

From [docs/benchmarks.md](../benchmarks.md), one development machine (4 vCPU, local PostgreSQL,
a local directory in place of R2). Differences of about a third between runs are noise here.

| Posts |    Sync | Re-sync, one post changed | Edit to new preview p50 | Publish | Release size |
| ----: | ------: | ------------------------: | ----------------------: | ------: | -----------: |
|    10 |  307 ms |                     75 ms |                   17 ms |  128 ms |     0.77 MiB |
|   100 |  906 ms |                    227 ms |                   19 ms |  516 ms |     1.83 MiB |
|  1000 | 4978 ms |                   1978 ms |                   39 ms | 5216 ms |    12.51 MiB |

Browser inspection costs about one second whatever the blog size. On a 1,000-post re-sync, two
thirds of the time goes to the V2-era source snapshot and its artifact; writing posts once would
save it.

## Tests

Run here with `CHROMIUM_PATH=/opt/pw-browsers/chromium` and a local PostgreSQL 16:

- `pnpm check` from a clean build: format, lint, knip, `db:check` and typecheck passed. Tests:
  1,037 in 82 files, 1,029 passed, 8 skipped. One suite failed, as in Phase 7:
  `packages/infra/tests/runtime-database-role.integration.test.ts` cannot create its role on this
  machine's PostgreSQL (error `22023`); it fails the same way without Phase 8's changes, and CI
  runs it on its own database.
- Playwright, Docker-free, against `packages/app/dist` (`e2e/README.md`): `v3-exit.spec.ts` and
  `smoke.spec.ts`, 6 of 6 passed after the dependency upgrades.
- The core pack smoke (`.github/scripts/core-pack-smoke.mjs`) passed locally.
- CI on `33c1700` (the code of this report's commit): `check`, `e2e` (Docker Compose), `container`
  (image build and smoke), `pulumi` (preview of the stack) and `verify` all passed.
- Mutation checks, with each fix removed: the cross-tenant test fails without the Studio's blog
  guard; the engine's ended-elsewhere test times out without the generation stop; the core tests
  hang without the core limits (the parse blocks the event loop for minutes, so the test timeout
  cannot fire; killed after 120 s).

## Not done

- **No staging release and no deployment.** The spec does not allow deploying to production, and
  no staging stack exists. `RUNBOOK.md` describes the stack and the order; each step needs
  approval.
- **No independent security review.** The suites check the listed attacks. They do not show the
  render sandbox (Node's permission model in a child process) or the Studio and preview origins
  are complete.
- **Not run here**: the Docker Compose e2e, the S3 adapter tests and the container smoke (no
  Docker). CI ran them on this branch and they passed.
- **No real model was called**; generations use scripted models, as in every phase.
- **CLI 1.0.0 is not published.** Production pins 0.6.0, whose API v1 routes V3 retires; the
  runbook puts publishing and pinning before the cutover.
- **Remaining advisories** are in Pulumi's deployment toolchain and in an unused
  `@hono/node-server` function (dependencies.md).
- **Content import has no wall-clock limit**: the structure limits cover the parser costs found
  so far, not ones nobody has found yet.

## Recommendations

1. Create the staging stack, deploy this branch there through the runbook, and run the
   verification list, the worker smoke, the S3 tests and the application benchmark there.
2. Publish CLI 1.0.0 through the existing gate once staging works, and pin it.
3. Commission an independent review of the render sandbox and the Studio and preview origins
   before production.
4. Then the production cutover, approved separately, in a maintenance window.

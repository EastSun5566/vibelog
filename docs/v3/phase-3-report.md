# V3 Phase 3 report: publishing engine

Phase 3 turns a content snapshot and a design revision into a validated, immutable release that
can be made live atomically and rolled back. It did not touch production data or deployment.
The one migration was tested only on a local, throwaway PostgreSQL.

Decisions: ADR-017, ADR-018 and ADR-019 in [decisions.md](./decisions.md).

## Checklist

| Item | Result | Evidence |
| --- | --- | --- |
| Static HTML, RSS, sitemap, Pagefind index, Markdown exports, llms.txt | From Phase 0 (`buildSite`); output identical to V2's golden files where V2 had them | `tests/publish.test.ts` |
| Trusted client assets | Platform CSS, syntax CSS, Pagefind's component UI; no other script runs (ADR-013) | `tests/render.test.ts`, browser smoke |
| Validate complete release | `scanRelease` plus `validateRelease`: files expected and unexpected, symlinks, document check from disk, one article per post, links and assets, CSS hiding the article or search, size limits | `tests/release.test.ts` (14 tests) |
| Integrate artifact storage | `ReleaseStore` port with memory and directory adapters; hashes rechecked on upload; partial uploads discarded. **The S3 adapter is not wired** (see below) | `tests/publish-release.test.ts` |
| Atomic release activation | Compare-and-swap on the live release: memory, directory host (`rename(2)` of a symlink) and Postgres (`activateReleaseIfLive`, blog row locked) | `tests/publish-release.test.ts`, `packages/app/tests/v3-schema.integration.test.ts` |
| Release rollback | `rollbackRelease` (same compare-and-swap, nothing rebuilt); the V2 editor's `activateExistingRelease` works on V3 rows | same |

**Exit criterion**: "The output can be deployed to an ordinary static web server and all core
blog functionality works."

The fixture blog and a 25-post blog were published through `publishSite` into the directory host
(`pnpm --filter @vibelog/engine site --release <dir> [count]`). The browser smoke test then
served `<dir>/<blog>/current` with a plain `node:http` file server, and all 11 checks passed:
- home and post pages;
- Markdown, code and MathML;
- the CSP blocking inline scripts;
- archive pagination;
- a non-ASCII tag page;
- the 404 page;
- RSS and sitemap XML;
- Chinese and English search, including in a sandboxed iframe;
- a post read with JavaScript disabled.

## Failure behavior (tested)

| Failure | What happens |
| --- | --- |
| Design does not compile, or the release has a validation error | `invalid`, with diagnostics; nothing uploaded |
| A file changes between validation and upload | Upload fails on the hash check; partial release discarded |
| Upload fails part-way | No new uploads start, running ones finish, then the release is discarded; live release unchanged |
| Recording fails | `storage`; files kept (the record may exist), nothing live |
| Another release went live meanwhile | `conflict`; this release stays recorded, not live |
| Two publishes (or six activations, in Postgres) race | Exactly one wins |
| Rollback to another blog's or an unknown release | `not-found` |

Two defects were found by these tests and fixed:
- Uploads kept running after a failed upload had been discarded.
- The first version of the database check accepted a V3 row with no manifest hash, because a
  regular-expression match on `NULL` is not false.

## Database (migration `0009_v3_releases`)

- `published_releases.theme_revision_id` is nullable, and `manifest_hash` is added.
- A V2 row must have its theme and no V3 column. A V3 row must have all V3 columns and no theme.
- The new `AppDatabase.recordV3Release` and `activateReleaseIfLive` are the Postgres halves of the
  publisher's ports.
- With migrations 0008 and 0009 applied to a fresh database, all app tests pass: 362 passed and
  2 skipped (the S3 file was skipped for want of an endpoint). This includes 10 V3 schema and
  release tests.

## Performance

One run on a 4-core Xeon VM, from `docs/benchmarks.md`:

| Posts | Full build | Release files | Release size | Scan + validate before upload |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 857 ms | 65 | 0.69 MiB | 35 ms |
| 100 | 767 ms | 346 | 1.66 MiB | 136 ms |
| 1,000 | 2,615 ms | 3,153 | 11.33 MiB | 1,045 ms |

Validation re-parses every page, so it grows with the page count. At 1,000 posts it adds about
40% to the build. Upload time to S3 was not measured.

## Known gaps

- **The app does not publish V3 yet.** `publishSite` is not called by the app's publish
  operation. That needs the S3 `ReleaseStore` (over `ArtifactStore.putObject` and
  `deleteArtifact`), the Postgres registry (over the two new database methods) and the app
  building the engine. As with the Phase 1 adapters, this is Phase 7.
- **Unrecorded uploads are not cleaned up.** A release whose recording failed leaves its files
  behind. A periodic sweep for release artifacts with no record is needed, and it should cover
  orphaned `design_workspaces` rows (Phase 1) at the same time.
- **The CSS hiding check is static** (ADR-017). It ignores the cascade and skips selectors it
  cannot decide. The browser inspection in Phase 6 replaces it as the real gate.
- **The directory host's compare-and-swap is per process.** It is for development and
  self-hosting with one publisher, not for several.
- **No "trusted runtime" script of our own**: the only client script is Pagefind's UI. The
  spec's `trusted-runtime.js` has nothing to do yet.

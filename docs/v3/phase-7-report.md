# V3 Phase 7 report: application integration

Phase 7 puts the V3 engine into the app. Sync imports content snapshots, the Studio edits design
revisions, the worker runs design generations, and publishing builds V3 releases. The V2 editor,
its design code and its preview path are gone from the app. V2 releases that are already live
keep serving, and can still be restored.

This phase made no change to production data, deployed nothing and published no package. It
made no call to a real model (see "Not done").

Decisions: ADR-026, ADR-027 and ADR-028 in [decisions.md](./decisions.md).

## What was built

- **Engine** (`82f7f64`):
  - `GenerationService` gains a `schedule` hook and `execute(id)`: the web process starts a
    generation, a worker runs it.
  - A run polls its store for a cancel from another process. A second execution of a run that
    a dead process started marks it interrupted.
  - Preview sessions retry a compare-and-swap lost to another process.
- **App foundations** (`e616e44`):
  - Postgres stores for design revisions and the draft pointer, Studio sessions
    (compare-and-swap, each file text stored once), generations with a numbered event log
    shared by web and worker.
  - Content snapshots in `content` artifacts with an in-memory LRU; release files in `release`
    artifacts recorded in `published_releases`.
  - Migration 0010: the session and generation tables and release file counts (additive).
  - `OBJECT_STORE=filesystem` for development and tests; production refuses it.
  - The image builds the engine and the Studio.
- **Operations** (`0bee87d`):
  - Sync fetches posts with the HackMD source of `@vibelog/core`, stores the source artifact
    as before, and imports it as a content snapshot. No Astro build runs.
  - Publish uses the engine's build → validate → upload → record → activate flow, and refuses
    a publish when another release went live first.
  - `design_generation` operations, queued by the web process and run by the worker.
  - Blogs synced before V3 get a content snapshot from their existing source artifact on first
    use, and a `system` revision of the default design.
  - Operations queued by the V2 editor fail with a message to retry.
  - Daily cleanup releases unreachable content snapshots, abandoned uploads, expired Studio
    sessions and old generations.
- **Web** (`3d20b1f`):
  - The Studio at `/studio/` on the app origin, behind the writer's session and limited to
    their blog. The preview origin serves V3 capability URLs instead of the V2 preview cookie.
  - The dashboard at `/editor` replaces the V2 editor: Open Studio, sync, article selection,
    blog details, publish, release history with restore, agent access and deletion.
  - V3 releases are served on the public host with the engine's CSP.
- **Anonymous `/@name` previews** (`da22662`, ADR-026): built with `buildSite` and the default
  design. The anonymous AI design is retired.
- **Agent API v2 and CLI 1.0.0** (`93d17ab`, ADR-027): design endpoints over V3 files, v1
  retired except pairing and session. CLI 1.0.0 is versioned, not published.
- **Cleanup** (`a1ea187` and this commit):
  - Removed from the app: theme studio, design presets, design draft builds, build and search
    caches, the V2 inspector and preview plumbing in the browser client, unused editor CSS,
    and the V2 design, preview-session and publish methods of `AppDatabase` with their tests.
  - Daily AI limits apply to V3 generations again (`VIBELOG_AI_USER_DAILY_LIMIT` 20,
    `VIBELOG_AI_GLOBAL_DAILY_LIMIT` 200). V2 enforced them in its design operation; a refused
    start gives its count back, and a used-up limit answers 429 in the Studio.
  - `e2e/smoke.spec.ts` rewritten for V3; new `e2e/v3-exit.spec.ts`; a Docker-free run
    (`e2e/fixture-mailpit.mjs`, [`e2e/README.md`](../../e2e/README.md)).
  - The V2 design migration rehearsal (`scripts/test-design-v2-migration.ts`) is removed: it
    needs V2 editor history that V3 no longer creates.

## Bugs the browser run found

Running the whole stack in a browser found these; each fix has a test that fails without it.

| Bug | Cause | Fix and test |
| --- | --- | --- |
| Every sync in the worker failed with `Illegal invocation` | `@hono/node-server` 1.x replaces the global `Response` with one that has no `bytes()`; Shiki calls it to load its WASM | `server-runtime.ts` adds `bytes()` to that `Response`; `tests/server-runtime.test.ts` |
| Studio requests with a body failed behind the real Node server | the adapter's request could not be another request's init | the Studio mount copies method, headers, body and signal; `v3-web.integration.test.ts` "forwards Studio requests with their bodies through the Node server" (also covers a chunked DELETE through the body limit) |
| Deleting a published V3 blog or an account failed (`deleteError=cleanup`) | `content_snapshots` and `blog_v3_state` rows kept their artifacts referenced | `beginBlogDeletion` deletes them first; `database.integration.test.ts` "deletes a published V3 blog with its content snapshots and artifacts". While the deletion runs, agent `context` now reports `draftReady: false` |
| Dashboard in-place refresh, operation progress and remembered sections did not work | the dashboard page stopped loading `/assets/client.js` | the script is back; `v3-web.integration.test.ts` checks it |
| Preview and public stylesheets did not load on plain-HTTP dev hosts | the engine CSP has `upgrade-insecure-requests`, so `http://*.localtest.me` subresources moved to HTTPS | local defaults moved to `localhost` / `*.localhost`, which browsers treat as secure (`config.ts`, `compose.yml`, `.env.example`, README) |

An attempt to stop the adapter replacing the globals (`overrideGlobalObjects: false`) broke
Hono's body limit on body-less requests and was reverted.

## Checklist

| Item | Result | Evidence |
| --- | --- | --- |
| Import content | HackMD sync → source artifact → content snapshot; pre-V3 blogs bootstrapped from their source | `v3-operations.integration.test.ts`; e2e "imports, designs, previews, publishes and restores a blog" |
| Design | Studio edits and saves revisions; agent API v2 and CLI save revisions with CAS on the base revision | `v3-web.integration.test.ts`; e2e smoke "agent draft access" (stale base revision → 409), "CLI first release" |
| Preview | Studio preview renders the unsaved buffer on the preview origin | e2e exit test polls the preview frame's background before Save |
| Publish | V3 release built, validated, uploaded and activated; public host serves it with `default-src 'none'` | e2e exit test; `v3-operations.integration.test.ts` |
| Restore | Restoring the first release makes it live again; the draft keeps the newer design | e2e exit test (public background returns to the first color, "Unpublished changes" shown) |
| Existing live artifacts preserved | Restore and serving only read `published_releases`; no data migration | `v3-schema.integration.test.ts`, `database.integration.test.ts` |
| Generations across processes | Started in web, run in worker, events polled for SSE, cancel and interrupted-run recovery | engine `agent.test.ts`; `v3-stores.integration.test.ts` |
| Daily AI limits | User and global limits, count returned on refusal | `generation-quota.test.ts`, `generation-quota.integration.test.ts` |

**Exit criterion**: "A user can import content, design a Blog, preview it, publish it and
restore a previous release." Met in a browser against the real web and worker processes, local
PostgreSQL 16 and filesystem artifacts: `e2e/v3-exit.spec.ts` passed 3 runs out of 3. The full
browser suite (6 tests) passed.

## Tests

Run here (all with `CHROMIUM_PATH=/opt/pw-browsers/chromium` and a local PostgreSQL 16):

- `pnpm check`: format, lint, knip, `db:check`, typecheck and all unit and integration tests,
  including the app's Postgres integration tests. Format, lint, knip, `db:check` and typecheck
  passed. Tests: 881 in 78 files, 873 passed, 8 skipped. One suite failed:
  `packages/infra/tests/runtime-database-role.integration.test.ts` (6 tests) cannot create its
  role on this machine's PostgreSQL (error `22023`). It fails the same way on `a1ea187` without
  this commit's changes, and Phase 7 did not change `packages/infra`; it is an environment
  issue here, not checked further. CI runs it on its own database.
- Playwright, Docker-free (`e2e/README.md`): `smoke.spec.ts` (5 tests) and `v3-exit.spec.ts`
  (1 test), 6 of 6 passed.
- The V2 design migration tool in audit mode against the V3 e2e database: no V1 revisions,
  nothing to convert.

## Not done

- **No real model was called.** Generations in tests use scripted models. The Studio shows the
  AI panel whether or not a model API key is configured; without one, a generation fails when
  it calls the model (not exercised here). Hiding the panel when no key is set is a small
  follow-up.
- **Not run here**: the Docker Compose e2e (`pnpm test:e2e`), the S3 adapter integration tests
  and the container smoke. Docker is not available in this environment; CI runs them. The CI
  container smoke still uses `app.localtest.me`; it makes HTTP requests, not browser loads, so
  `upgrade-insecure-requests` does not affect it.
- **Browser inspection in production** is off by default (`VIBELOG_INSPECTION=chromium` turns
  it on). The image has no Chromium, and egress rules for it are Phase 8.
- **The `postgres` worker runs one operation at a time.** A long design generation delays
  syncs and publishes behind it. Cloud Tasks delivery is not affected; self-hosters can run
  more workers.
- **CLI 1.0.0 is not published.** A pinned 0.x `VIBELOG_AGENT_CLI_VERSION` is ignored with a
  warning, so the hosted agent prompt stays off until 1.0.0 is published and pinned. The
  production stack pins 0.6.0 today; publishing needs explicit approval.
- **Kept on purpose**: the V2 design migration tool and workflow (ops tooling outside the
  request path), `createBlog`'s initial V2 theme row (so a rollback to the V2 app still finds
  one), and V2 tables and columns (no destructive migration).
- **`stateVersion` does not cover the V3 draft pointer.** Agent design saves are checked
  against `baseRevisionId` instead, so a Studio save does not invalidate an agent's pending
  sync or selection change. This is intended (ADR-027), and noted because it differs from v1.
- **Removed product behaviour**: the anonymous AI design on `/@name` previews (ADR-026), and
  the V2 editor checks in `smoke.spec.ts` with it.
- **No independent security review** of the Studio mount, the preview origin or the render
  sandbox.

## Recommendations for Phase 8

- Publish CLI 1.0.0 through the existing gate and pin it, after the app is deployed to staging.
- Run the Docker Compose e2e and the container smoke in CI on this branch before any deploy.
- Put Chromium in the worker image with egress denied at the network level, then turn on
  inspection in staging.
- Run a few real generations in staging with the chosen model, within the daily limits, before
  choosing the default strategy (Phase 6's strategy benchmark).
- Hide or disable the AI panel when no model key is configured.

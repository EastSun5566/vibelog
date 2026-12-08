# VibeLog application

This package builds the management app and its background worker from one image.

## Entrypoints

- `dist/web-main.js`: authentication, the blog dashboard, the Studio (`/studio/`), previews, and published sites.
- `dist/worker-main.js`: operations (sync, publish, design generations), outbox delivery, and maintenance.
- `dist/migrate.js`: checked-in PostgreSQL migrations.
- `dist/migrate-design-v2.js`: one-time, guarded conversion of saved V1 designs and drafts.

The containers keep no durable state on disk. Runtime queries use pooled `DATABASE_URL`; migrations use the direct `DATABASE_MIGRATION_URL`. PostgreSQL stores application state and S3-compatible storage holds generated sites.

## Boundaries

Provider-neutral interfaces live in `src/ports`; integrations live in `src/adapters`; `src/runtime-dependencies.ts` connects them. Production uses R2, Cloud Tasks, and Resend. Local Compose substitutes an S3 mock, a PostgreSQL outbox worker, and Mailpit.

Queue modes are intentionally small:

- `direct`: in-process jobs for `pnpm dev`.
- `postgres`: durable Compose and self-hosted worker.
- `cloud-tasks`: managed delivery to the private production worker.

Sites are built by the V3 engine (`@vibelog/engine`): design templates render in a pool of sandboxed processes, and a release is validated as a whole before it is uploaded and activated. Sync still fetches posts with the HackMD source of `@vibelog/core`, then imports them as a content snapshot; no Astro build runs. Direct calls can overlap for different blogs. The `postgres` worker runs one operation at a time, so a long design generation delays syncs and publishes queued behind it; run more workers if that matters. Production admits one request per worker instance to bound memory; the existing instance and Cloud Tasks limits still apply.

Browser inspection for the design agent is off by default. `VIBELOG_INSPECTION=chromium` (with `CHROMIUM_PATH`) turns it on in the process that runs generations; the production image has no browser.

Every durable mode uses the same operation lease and idempotency rules. See [`.env.example`](../../.env.example) for configuration and the [root README](../../README.md) for commands.

## Browser authentication

Magic links expire after ten minutes and can be used once. Only a hash of the link token is stored. When deploying the hashed-token change, links issued by the older app become invalid; request a new link after deployment. Existing signed-in sessions remain valid, so no data migration or logout is required.

Browser sessions last twelve hours and become eligible for refresh after one hour. Every session read still checks the database, so logout and revocation take effect immediately. Session refresh cookies are forwarded to the browser. Authentication bodies are limited to 16 KiB, and authentication responses and session-dependent pages/APIs use `private, no-store`. Public blog caching is unchanged. Automatic linking of new Google/GitHub accounts requires verified email addresses on both accounts.

## V2 design cutover

This section is for operators of a V2 deployment that still holds V1 designs. The V3 app does not read IR designs; this tool stays only for that history. The design converter preserves every revision and rebuilds each current draft from its frozen source. Published artifacts remain unchanged. Run it only in a maintenance window after taking a database backup and stopping all web writes, workers, Cloud Tasks delivery, and scheduled jobs. `--maintenance-mode` is an operator assertion, not an automatic traffic block. Keep writers stopped until the V2-only app is deployed; the old app cannot read converted designs. Do not deploy the V2-only app before conversion.

With the same database and object-store environment used by the worker, run `pnpm --filter @vibelog/app db:migrate-design-v2` first. This is read-only and reports `v1Revisions`. Review the count and then run `pnpm --filter @vibelog/app exec node dist/migrate-design-v2.js --apply --maintenance-mode --expected-v1=<count>`. Run the read-only command again and require `v1Revisions: 0` and `v1PreviewSessions: 0` before resuming traffic. The conversion checks for active operations and changed inputs, switches all drafts in one database transaction, and removes uncommitted candidate objects on failure. A failed or interrupted run should be audited again before retrying; do not reset or delete the historical revisions.

## Agent onboarding

The current agent API is `/api/agent/v2` (ADR-027 in [`docs/v3/decisions.md`](../../docs/v3/decisions.md)). It accepts a separate opaque bearer grant, never a browser session. Pairing lasts ten minutes; the human signs in, confirms the code and explicitly approves a twelve-hour grant at `/agent/authorize`, with or without publishing permission. Approval/revocation forms use the normal Origin and CSRF checks. Tokens and private device codes are stored only as hashes; the one-time token response is not logged. `/account/agents` lists active grants and allows owner-only revocation.

The JSON API provides `session`, `context`, paginated `posts`, `design/guide`, `design`, `design/validate`, `connect`, `sync`, `identity`, `selection`, `publish` and owner-scoped `operations/{id}`. Design endpoints read and change the V3 design files: `POST /design/validate` renders `{ baseRevisionId, changes }` without saving, and `POST /design` saves them as a draft revision when `baseRevisionId` is still the draft (409 `state_changed` otherwise). There are no restore, export, deletion or hosted Generate endpoints. See the [CLI JSON inputs](../cli/README.md).

On `/api/agent/v1`, pairing, the token poll and the session still answer, so a 0.x CLI can sign in and out; every other route answers 410 `api_version_retired`.

Anonymous login requests are limited per client before the shared budgets: ten pairing creations/hour and sixty token requests/minute. Production requires an opaque, signed client key from the Cloudflare Worker; direct Cloud Run calls and caller-supplied IP headers cannot supply this identity. Self-hosting uses the socket peer (clients behind a reverse proxy share its budget). Invalid, expired, consumed and too-frequent device polls do not consume the secondary global poll budget. The global caps remain resource safeguards, not protection against a distributed attack.

Mutations require `Idempotency-Key`. Sync, identity, selection and publish also require the context's `stateVersion`; design saves are checked against `baseRevisionId` instead. A transaction locks the owner and blog, checks state, claims the request key, admits quota, and inserts the operation/outbox. A replay returns its original result before stale-state checks; different input under the same key is a conflict. No-op details/selection edits do not start builds. User/global build limits are 10/50 per UTC day, separate from hosted AI usage; design saves run no build and have no daily quota.

Daily maintenance removes expired pairings/grants and old usage/request records. Pending operations keep their idempotency records. Account deletion cascades grants and removes user usage. The additive Drizzle migration must run before serving the new endpoints; existing designs and published releases do not change.

Leave `VIBELOG_AGENT_CLI_VERSION` unset until the independent CLI publish gate and API deployment are complete. A tested, pinned stable 1.x version enables the homepage prompt and `/agent-setup/prompt.md`; it does not automatically install or publish a package. A pinned 0.x version is ignored with a warning, because 0.x CLIs speak the retired v1 API.

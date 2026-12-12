# VibeLog application

This package builds the management app and its background worker from one image.

## Entrypoints

- `dist/web-main.js`: authentication, the blog dashboard, the Studio (`/studio/`), previews, and published sites.
- `dist/worker-main.js`: operations (sync, publish, design generations), outbox delivery, and maintenance.
- `dist/migrate.js`: checked-in PostgreSQL migrations.
- `dist/aio-main.js`: the all-in-one image (`-aio` tag) only. It starts PostgreSQL on a volume, runs the migrations, then the web and worker processes, and stops all of them when one exits.

Runtime queries use pooled `DATABASE_URL`; migrations use the direct `DATABASE_MIGRATION_URL`. PostgreSQL stores application state; generated sites go to S3-compatible storage (`OBJECT_STORE=s3`) or to a directory shared by the web and worker processes on one machine (`OBJECT_STORE=filesystem`, an absolute `OBJECT_STORE_DIRECTORY`). Sign-in links go by Resend, Mailpit, or `EMAIL_PROVIDER=log`, which writes them to the log for a single-user machine.

## Boundaries

Provider-neutral interfaces live in `src/ports`; integrations live in `src/adapters`; `src/runtime-dependencies.ts` connects them. Production uses R2, Cloud Tasks, and Resend. Local Compose substitutes an S3 mock, a PostgreSQL outbox worker, and Mailpit. Self-hosting uses the PostgreSQL worker and filesystem storage.

Queue modes are intentionally small:

- `direct`: in-process jobs for `pnpm dev`.
- `postgres`: durable Compose and self-hosted worker.
- `cloud-tasks`: managed delivery to the private production worker.

Sites are built by `@vibelog/core`: design templates render in a pool of sandboxed processes, and a release is validated as a whole before it is uploaded and activated. Sync fetches posts with core's HackMD source and imports them as a content snapshot. Direct calls can overlap for different blogs. The `postgres` worker runs one operation at a time, so a long design generation delays syncs and publishes queued behind it; run more workers if that matters. Production admits one request per worker instance to bound memory; the existing instance and Cloud Tasks limits still apply.

Every durable mode uses the same operation lease and idempotency rules. See [`.env.example`](../../.env.example) for configuration and the [root README](../../README.md) for commands.

## Browser authentication

Magic links expire after ten minutes and can be used once. Only a hash of the link token is stored.

Browser sessions last twelve hours and become eligible for refresh after one hour. Every session read still checks the database, so logout and revocation take effect immediately. Session refresh cookies are forwarded to the browser. Authentication bodies are limited to 16 KiB, and authentication responses and session-dependent pages/APIs use `private, no-store`. Public blog caching is unchanged. Automatic linking of new Google/GitHub accounts requires verified email addresses on both accounts.

## Agent onboarding

The current agent API is `/api/agent/v2` (ADR-027 in [`docs/v3/decisions.md`](../../docs/v3/decisions.md)). It accepts a separate opaque bearer grant, never a browser session. Pairing lasts ten minutes; the human signs in, confirms the code and explicitly approves a twelve-hour grant at `/agent/authorize`, with or without publishing permission. Approval/revocation forms use the normal Origin and CSRF checks. Tokens and private device codes are stored only as hashes; the one-time token response is not logged. `/account/agents` lists active grants and allows owner-only revocation.

The JSON API provides `session`, `context`, paginated `posts`, `design/guide`, `design`, `design/validate`, `connect`, `sync`, `identity`, `selection`, `publish` and owner-scoped `operations/{id}`. Design endpoints read and change the design files: `POST /design/validate` renders `{ baseRevisionId, changes }` without saving, and `POST /design` saves them as a draft revision when `baseRevisionId` is still the draft (409 `state_changed` otherwise). There are no restore, export, deletion or hosted Generate endpoints. See the [CLI JSON inputs](../cli/README.md).

Every route of the retired `/api/agent/v1` answers 410 `api_version_retired`, telling a 0.x CLI to update.

Anonymous login requests are limited per client before the shared budgets: ten pairing creations/hour and sixty token requests/minute. Production requires an opaque, signed client key from the Cloudflare Worker; direct Cloud Run calls and caller-supplied IP headers cannot supply this identity. Self-hosting uses the socket peer (clients behind a reverse proxy share its budget). Invalid, expired, consumed and too-frequent device polls do not consume the secondary global poll budget. The global caps remain resource safeguards, not protection against a distributed attack.

Mutations require `Idempotency-Key`. Sync, identity, selection and publish also require the context's `stateVersion`; design saves are checked against `baseRevisionId` instead. A transaction locks the owner and blog, checks state, claims the request key, admits quota, and inserts the operation/outbox. A replay returns its original result before stale-state checks; different input under the same key is a conflict. No-op details/selection edits do not start builds. User/global build limits are 10/50 per UTC day, separate from hosted AI usage; design saves run no build and have no daily quota.

Daily maintenance removes expired pairings/grants and old usage/request records. Pending operations keep their idempotency records. Account deletion cascades grants and removes user usage.

`VIBELOG_AGENT_CLI_VERSION` pins the CLI version that the homepage prompt and `/agent-setup/prompt.md` tell agents to install; unset, both are off. Pin only a published, tested 1.x version; setting it installs or publishes nothing. A pinned 0.x version is ignored with a warning, because 0.x CLIs speak the retired v1 API.

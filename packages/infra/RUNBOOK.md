# Production bootstrap runbook

Use this runbook only when creating or repairing the production stack. Normal releases use the manual **Deploy production** GitHub workflow described in [README.md](README.md).

## Prerequisites

- A GCP project with billing and required service APIs enabled.
- Cloudflare, Neon, Resend, and Pulumi Cloud accounts.
- The Pulumi `prod` stack and matching ESC environment.
- A running Docker daemon authenticated to the configured public GHCR repository with package write access.
- The short-lived GCP deployment identity described below.

The stack creates application infrastructure, but it does not create provider accounts, the GCP project, or its billing relationship.

## Stack configuration

Keep public identifiers in `Pulumi.prod.yaml`:

```yaml
config:
  gcp:project: <gcp-project-id>
  vibelog:deploymentPhase: foundation
  vibelog:environment: prod
  vibelog:containerImageRepository: ghcr.io/<owner>/<image>
  vibelog:gcpRegion: <gcp-region>
  vibelog:cloudflareAccountId: <cloudflare-account-id>
  vibelog:cloudflareZoneId: <cloudflare-zone-id>
  vibelog:rootDomain: example.org
  vibelog:neonOrgId: <neon-organization-id>
  vibelog:neonRegionId: aws-ap-southeast-1
  vibelog:minInstances: 0
  vibelog:maxInstances: 3
  vibelog:r2Location: apac
environment:
  - <esc-project>/prod
```

`containerImageRepository` is required only in application mode and must name a public GHCR package without a tag. Optional application settings are `aiProvider`, `aiModel`, `aiApiKeyEnv`, `googleAnalyticsMeasurementId`, `agentCliVersion`, and `neonProjectName`. The Neon project name defaults to `vibelog-<environment>`.

`agentCliVersion` enables the homepage agent prompt and `/agent-setup/prompt.md` on web only. Pin a stable CLI version after verifying anonymous npm installation and the deployed draft API; omit the setting to keep the prompt disabled.

Store these secret `vibelog:` values in ESC:

- `cloudflareR2ApiToken`
- `cloudflareDeliveryApiToken`
- `neonApiKey`
- `resendManagementApiKey`
- `supportForwardingDestination`
- `objectStoreAccessKeyId`
- `objectStoreSecretAccessKey`
- `betterAuthSecret`
- `aiApiKey`
- `edgeSharedSecret`

For production deployments, also set the non-secret ESC value `vibelog:maintenanceStage` to `normal`, `draining`, or `locked`. Self-hosted instances default to `normal`. The deployment workflow requires an explicit production value and reports the stage applied by Pulumi.

The environment must also expose the short-lived `GOOGLE_OAUTH_ACCESS_TOKEN`. Never put credentials in the repository or non-secret stack outputs.

Use separate Cloudflare credentials for R2 administration, Worker and DNS delivery, and bucket-scoped application object access. Pulumi creates a sending-only Resend runtime key and injects it into Cloud Run; do not copy that runtime key into ESC.

Keep each credential narrowly scoped:

- R2 management: account-level Workers R2 Storage Write.
- Delivery: Workers Scripts Write on the account; DNS Write, Workers Routes Write, Email Routing Addresses and Rules Read/Write, and Zone Settings Read/Write on the zone.
- Application storage: Object Read & Write on the production bucket only.

## Deployment identity

The bootstrap identity is `vibelog-deployer@<gcp-project-id>.iam.gserviceaccount.com`.

Normal deployments use resource-level roles created by the stack. The first application update temporarily requires project-level `roles/iam.serviceAccountAdmin` because the runtime service accounts do not exist yet. Remove that project role immediately after Pulumi creates the service accounts and their scoped bindings.

The deployment smoke also needs permission to create and delete tasks on the operation queue and to act as the task-invoker service account. Public callers never receive these permissions.

## First deployment

1. Enable the required GCP service APIs with a project owner. Do not grant Service Usage Admin to the deployer.
2. Configure ESC workload identity and the provider credentials above.
3. Set `deploymentPhase: foundation`, run preview, and apply the protected R2, Neon, Resend, and email-routing resources. The program can create everything from `application`, but this gate makes first-time credential and DNS failures easier to isolate.
4. Create Object Read & Write credentials scoped to the production R2 bucket, save them in ESC, and run the S3 integration test.
5. Approve Cloudflare's forwarding-destination email. Confirm Resend domain verification and Email Routing readiness.
6. Add the application secrets, set `deploymentPhase: application`, and review the complete preview.
7. Grant the temporary first-update IAM role, run one `pulumi up`, verify the scoped bindings, then remove the temporary role.
8. Verify magic-link login, support forwarding, sync, preview, publish, rollback, and a wildcard author hostname over HTTPS.

The image resource builds from the checked-out source and pushes to public GHCR. Cloud Run and the migration gate consume its immutable digest even though the registry upload tag is mutable.

### Database identities

The Neon owner connection is reserved for migrations and SQL role administration. Foundation creates a protected `vibelog_runtime` role through SQL; Neon API-created roles inherit `neon_superuser` and are unsuitable here. Web and worker share the runtime pooler URL, which is a Pulumi secret. Its random password is generated once and stored in encrypted state, not ESC or source control.

The runtime role can connect, use `public`, read/write application tables, and use sequences. It cannot create schemas, permanent or temporary tables, alter/drop tables, truncate data, assume another role, or read the `drizzle` migration journal. Owner-specific default privileges grant access to future migration tables. The migration resource depends on role setup, so this also works for an empty database.

The SQL policy requires PostgreSQL 17, matching the foundation project and Compose test database. Integration tests must use the same major version; it is not a bootstrap policy for older self-hosted databases.

Role setup revokes database CREATE/TEMP and public-schema CREATE from `PUBLIC`; a role-specific revoke alone cannot deny those shared grants. This is intentional for the dedicated VibeLog database. Owners retain schema administration; do not apply this policy to a shared database without reviewing other clients. An existing same-name role is never adopted, and unexpected memberships or ownership cause a safe failure.

Role updates preserve the original password; there is no in-place password-rotation input yet. If it is exposed, handle rotation as a dedicated reviewed incident change: revoke compromised access and active sessions, provision a fresh identity, then reconcile Pulumi state, Secret Manager versions and runtime revisions. Do not simply unprotect/replace the same-name role (creation and the preview guard both reject that), or change its password without reconciling encrypted state. Restoring normal access requires runtime smoke tests with the replacement credentials.

Before the first production rollout, validate SQL role creation and pooler authentication against an isolated Neon branch. Local PostgreSQL tests cover SQL privileges and application behavior, not Neon's managed-role restrictions. Preview should create only the protected runtime role and normally rotate the runtime DATABASE_URL secret version and web/worker revisions; it must not replace the Neon project or other stateful resources. After deployment, smoke-test login, editor and private worker with the new credentials. Keep the direct owner output limited to authorized maintenance/migration workflows. Self-hosted deployments supply their own separate migration and runtime URLs.

## Failure and recovery rules

- Never bypass Pulumi to update Cloud Run, DNS, R2, Neon, or Resend resources it owns.
- Never approve a preview that deletes or replaces a protected stateful resource without an explicit recovery plan.
- An active operation lease must remain retryable. Delivery retries outlive the lease, while PostgreSQL limits execution attempts.
- Completion, failure, and progress writes require the current attempt identity so an old worker cannot overwrite a newer claim.
- The worker smoke intentionally executes one invalid-theme fixture through Cloud Tasks and removes the task and database fixture afterward. It does not replace the full local E2E suite.

## Maintenance window

Use the same **Deploy production** workflow and exact main commit for each stage change. Review the Pulumi preview at every step. The workflow allows `normal → draining → locked → normal` and safe retries of the current stage; it rejects other transitions.

1. Set `vibelog:maintenanceStage` to `draining` in prod ESC, then deploy. Public entry points and the direct web URL return uncached 503 except `/health`. The worker continues queued work; daily cleanup pauses while outbox recovery stays active.
2. Wait for old web requests to end. Confirm there are no queued or running operations, pending outbox rows, Cloud Tasks tasks, or in-flight worker requests. The deployment checks the first two database counts. **Cloud Tasks and in-flight requests must be checked independently** before selecting `confirmDrained` on the next workflow run.
3. Set the stage to `locked`, select `confirmDrained`, and deploy the same application commit. Both Scheduler jobs pause, and new worker requests return uncached 503. Verify both Cloud Run revisions are ready and `/health` works. Keep the site locked while backing up and changing incompatible data.
4. After the migration and new application revision are verified, set the stage to `normal`, select `confirmResume`, and deploy. Confirm web, edge, private worker smoke, and both Scheduler jobs. A locked deployment intentionally skips worker smoke until this step.

Do not unlock simply because the deployment succeeded. Before an irreversible data conversion, test a database backup restore on an isolated copy and record its recovery point. After conversion commits, do not roll back only the runtime image to a version that cannot read the new data.

### V3 engine cutover

V3 replaces the V2 design pipeline in the web and worker images (`docs/v3/decisions.md`, ADR-028). This cutover is done: V3 is live in production. The section is kept as a record; since `0012` the V2 operation types no longer exist and a V2 image cannot run against the database (see "Retiring V2 data" below).

**What changes in the data.** Migrations `0009`–`0011` only add or widen: new tables for content snapshots, design revisions, Studio sessions and generations; nullable columns on `published_releases`; check constraints dropped and re-added with more allowed values. No row is rewritten or removed. V2 drafts are not converted; a blog's first V3 action builds its content snapshot from its existing source artifact and starts from the default design. Existing live releases keep serving and stay restorable.

**Why a maintenance window.** The V3 worker refuses the V2 operation types (`generate_design`, `apply_design`, `activate_design`) with a message asking the writer to retry in the Studio, and a V2 web revision still serving during a rolling update would queue them. Drain first:

1. Publish `@vibelog/cli` 1.0.0 (agent API v2) and verify anonymous installation, or plan to remove `vibelog:agentCliVersion` for the window. The stack pins `0.6.0`, which calls agent API v1; V3 answers its routes with `410 api_version_retired`. Publishing needs separate approval.
2. `normal → draining → locked` with the V2 commit, as above. Confirm no queued or running operations and no Cloud Tasks tasks.
3. Take and record a restorable database backup.
4. Deploy the V3 commit while locked; the migration gate applies `0009`–`0011`. Set `agentCliVersion` to the new CLI version (or leave it out) in the same change. Confirm `PREVIEW_ORIGIN` (`https://preview.<root domain>`) resolves through the wildcard record and the edge Worker.
5. Verify while locked: `/health`, ready revisions, worker smoke after unlocking (it is skipped while locked).
6. `confirmResume` to `normal`. Verify: login, sync of a real HackMD account, opening the Studio, a CSS edit in the preview, publish, the release on the author's host, restore of the previous (V2) release and back, and the agent prompt page if enabled.

**Configuration.** The design agent uses the existing `aiProvider`, `aiModel` and `aiApiKey` settings. `VIBELOG_PREVIEW_AI_DAILY_LIMIT` is no longer read.

**Rolling back.** Before any V3 release goes live, the V2 image still runs on the migrated schema: roll back by deploying the V2 commit through the same window. Blogs created after the V2 cleanup have no V2 theme revision at all, so a V2 image cannot serve their dashboard. After V3 releases exist, a V2 image meets releases without a theme revision and serves V3 releases with the V2 content security policy, which blocks their style attributes. Then prefer fixing forward; to undo the change for a writer, restore their last V2 release from the dashboard (it is still stored). Restoring the database backup loses every write since the window and needs a new window.

**Capacity.** `docs/benchmarks.md` (application section) has the measured cost of sync, Studio edits and publish at 10, 100 and 1,000 posts on one development machine, with a local disk in place of R2. Measure again on staging before relying on them.

### Retiring V2 data

V3 is live, so the V2 data goes in two deployments. Neither needs a maintenance window: each migration only removes what the release still running during the rollout no longer reads.

1. **`0012_retire_v2_design`** (with the code that stops reading V2 data; applied in production on 2026-12-11, without a backup). It deletes the operations queued by the V2 editor (`generate_design`, `apply_design`, `activate_design`) and allows only `sync`, `publish` and `design_generation`. It expires `/@name` previews built by V2 past the prune window, so the next daily maintenance run deletes them with their stored builds (a visit before that rebuilds the preview with V3). It marks V2 draft artifacts for cleanup and clears `blogs.draft_artifact_id` and `draft_design_revision_id`. Releases from before V3 stop naming their theme (the foreign key is dropped); they keep serving and stay restorable.
2. **`0013_drop_v2_design`**, a later deployment, once the first is live everywhere (no running revision older than `0012`). It drops `theme_revisions`, the V2 `preview_sessions`, `published_releases.theme_revision_id`, `profile_previews.design` and `design_source`, and the two V2 columns of `blogs`. Take and record a restorable database backup first: nothing it drops can be rebuilt.

3. **No migration** (2026-12-12): the app stops serving, listing and restoring releases from before V3. A blog whose live release is still a V2 one shows as unpublished and answers 404 on its host until the writer publishes again; the next publish replaces it. What is left in the database: those `published_releases` rows (with their release artifacts until pruning removes them), `published_releases.content_version`, and the nullable V3 columns with the check constraint that allows rows without them. Removing them needs a migration and its own approval.

After `0012` a V2 image cannot run against the database at all. Fix forward.

### Staging release

There is no staging stack yet. A staging release of V3 needs, with approval for each:

- A `staging` Pulumi stack and ESC environment: its own GCP project or service names, Neon project, R2 bucket, Resend domain and a root domain separate from production (`vibelog:environment: staging`).
- Credentials scoped to the staging resources only; nothing shared with production.
- The V3 commit deployed with the steps above, then the verification list in step 6, the worker smoke, the S3 integration tests against the staging bucket, and the application benchmark against a copy of real-sized data.

Production is deployed only after staging is verified and the production deployment is approved separately.

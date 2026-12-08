# Browser tests

`pnpm test:e2e` runs `run-local.mjs`: it builds the images, starts the Compose stack (PostgreSQL,
the S3 mock, Mailpit, the HackMD fixture, web and worker) and runs the Playwright suite against
it.

- `smoke.spec.ts`: the full stack, the agent entry, agent design access over API v2, the CLI and
  an anonymous visitor.
- `v3-exit.spec.ts`: the V3 exit criterion. A writer imports their notes, designs the blog in the
  Studio and sees the preview change, publishes, publishes a change, and restores the first
  release.

## Without Docker

The web and worker processes run directly from `packages/app/dist`, with a local PostgreSQL,
artifacts in a directory and two fixture servers:

- `fixture-hackmd.mjs`: the HackMD site and API on port 4400.
- `fixture-mailpit.mjs`: the part of Mailpit's HTTP API the app and the tests use, on
  `MAILPIT_PORT`.

1. Build the packages and create an empty database (here `vibelog_e2e`, owned by `vibelog`):

   ```sh
   pnpm install
   pnpm -r build
   DATABASE_MIGRATION_URL=postgresql://vibelog:local@127.0.0.1:5432/vibelog_e2e \
     node packages/app/dist/migrate.js
   ```

2. Start the fixtures, the web process and the worker, each in its own terminal or in the
   background. The worker also listens on `PORT`, so give it another one.

   ```sh
   node e2e/fixture-hackmd.mjs
   MAILPIT_PORT=58025 node e2e/fixture-mailpit.mjs
   ```

   ```sh
   export APP_ORIGIN=http://localhost:3100 PORT=3100 HOST=127.0.0.1
   export HACKMD_BASE_URL=http://127.0.0.1:4400 HACKMD_API_URL=http://127.0.0.1:4400/v1
   export DATABASE_URL=postgresql://vibelog:local@127.0.0.1:5432/vibelog_e2e
   export BETTER_AUTH_SECRET=local-vibelog-secret-that-is-longer-than-thirty-two-characters
   export EMAIL_PROVIDER=mailpit MAILPIT_API_URL=http://127.0.0.1:58025
   export EMAIL_FROM='VibeLog <login@send.example.com>'
   export OBJECT_STORE=filesystem OBJECT_STORE_DIRECTORY="$(mktemp -d)"
   export OPERATION_QUEUE=postgres OPERATION_POLL_INTERVAL_MS=250
   export VIBELOG_AGENT_CLI_VERSION=1.0.0 GOOGLE_ANALYTICS_MEASUREMENT_ID=G-TEST123
   (cd packages/app && node dist/web-main.js) &
   (cd packages/app && PORT=3101 node dist/worker-main.js) &
   ```

3. Run the suite. `CHROMIUM_PATH` points Playwright at an installed Chromium when its own
   browser is not installed.

   ```sh
   E2E_APP_ORIGIN=http://localhost:3100 E2E_MAILPIT_URL=http://127.0.0.1:58025 \
     pnpm exec playwright test --trace off
   ```

The origin must be `localhost`: blogs are served on `<address>.localhost` and previews on
`preview.localhost`, which browsers resolve to this machine and treat as secure. Pages carry
`upgrade-insecure-requests` in their content security policy, so on any other plain-HTTP host
the browser moves their stylesheets and scripts to HTTPS and they fail to load. Node does not
resolve `*.localhost`, so the tests open blog pages in the browser.

This run does not cover the S3 adapter or the container images; CI's Compose run does.

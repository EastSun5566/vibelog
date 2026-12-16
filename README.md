<p align="center">
  <img src="./logo.svg" alt="VibeLog" width="72" height="72">
</p>

# VibeLog

[![CI](https://github.com/EastSun5566/vibelog/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/EastSun5566/vibelog/actions/workflows/ci.yml?query=branch%3Amain)
[![GHCR image release](https://img.shields.io/github/v/release/EastSun5566/vibelog?label=GHCR%20image&logo=docker)](https://github.com/EastSun5566/vibelog/pkgs/container/vibelog-app)

Keep writing in HackMD. Publish a real blog.

VibeLog turns your public HackMD notes into a blog with full-text search, RSS,
a sitemap, `llms.txt`, and a Markdown copy of each post.

## Publish a blog

1. Replace `hackmd.io` with `vibelog.org` in your public HackMD profile URL. For example,
   `hackmd.io/@you` becomes `vibelog.org/@you`.
2. Select **Claim this blog**, sign in, and verify ownership with a HackMD API token.
3. Choose your articles on the dashboard and design your blog in the Studio. Return to the
   dashboard and select **Publish first release** when your draft is ready.

See the [writer guide](https://vibelog.org/guide) to update or restore your blog, or
[set up a coding agent](https://vibelog.org/guide#coding-agent).

## Self-host VibeLog

### Try it in one container

Run PostgreSQL, the app, and its worker in one container. This example uses the published
`0.14.0-aio` tag. See the [image releases](https://github.com/EastSun5566/vibelog/pkgs/container/vibelog-app)
for other versions.

```sh
docker run -d --name vibelog --stop-timeout 30 -p 3000:3000 -v vibelog:/data \
  ghcr.io/eastsun5566/vibelog-app:0.14.0-aio
```

Open `http://localhost:3000` and sign in with any email address. For local use, get the sign-in
link with `docker logs vibelog`. Anyone with access to the log can use the link. Published blogs
use `http://<address>.localhost:3000`, and Studio previews use `http://preview.localhost:3000`.

For a public deployment, set `APP_ORIGIN=https://app.example.com`. Route `app.example.com`,
`preview.app.example.com`, and `*.app.example.com` to port 3000 through an HTTPS proxy.
Set `RESEND_API_KEY`, `EMAIL_FROM`, and `EMAIL_REPLY_TO` to send sign-in links by email.

Back up the volume mounted at `/data`. It holds the database, published sites, and generated
secrets. Keep `--stop-timeout 30` to give PostgreSQL time to stop cleanly. To enable the AI
designer, pass `-e OPENAI_API_KEY=…` or configure another provider with `VIBELOG_AI_PROVIDER`,
`VIBELOG_AI_MODEL`, and its API key.

### Run it with Compose

[`compose.selfhost.yml`](compose.selfhost.yml) runs PostgreSQL, the migrations, the app and the
worker as separate containers on one machine, sending sign-in links with Resend.

1. Copy [`.env.selfhost.example`](.env.selfhost.example) to `.env.selfhost` and fill in the settings.
   Set `VIBELOG_IMAGE` to a published version tag or digest.
2. Route the app, preview, and wildcard blog hosts to the local port over HTTPS. See the hostname
   settings in the example file.
3. Start the stack:

   ```sh
   docker compose --env-file .env.selfhost -f compose.selfhost.yml up -d
   ```

See the [infrastructure guide](packages/infra/README.md) for the hosted deployment and the
[bootstrap runbook](packages/infra/RUNBOOK.md) for setting up a new production stack.

## Develop locally

Install the Node.js version in [`.node-version`](.node-version), pnpm 12.15.0, and Docker with Compose.
From the repository root, run:

```sh
cp .env.example .env
pnpm install
docker compose up --build
```

Open [the local app](http://localhost:3000). Published blogs are served at
`http://<address>.localhost:3000` and previews at `http://preview.localhost:3000`: browsers
resolve `*.localhost` to this machine and treat it as secure, so the pages' content security
policy (`upgrade-insecure-requests`) does not move their requests to HTTPS. Read sign-in emails
in [Mailpit](http://localhost:8025).

Run `pnpm check` before submitting changes. To run the browser tests, install Chromium with
`pnpm exec playwright install chromium`, then run `pnpm test:e2e` (it uses Docker Compose).
[`e2e/README.md`](e2e/README.md) describes a run without Docker.

## Packages

- [`@vibelog/cli`](packages/cli/README.md) connects coding agents to a VibeLog blog.
- [`@vibelog/core`](packages/core/README.md) imports HackMD notes, renders Liquid designs in
  sandboxed processes, publishes static sites and runs the design agent.
- [`app`](packages/app) serves the dashboard, the Studio (design editor) and the preview app, and
  runs background jobs.
- [`edge`](packages/edge) routes requests to the right site.
- [`infra`](packages/infra) defines the hosted stack.

## License

[MIT](LICENSE)

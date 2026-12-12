<p align="center">
  <img src="./logo.svg" alt="VibeLog" width="72" height="72">
</p>

# VibeLog

[![CI](https://github.com/EastSun5566/vibelog/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/EastSun5566/vibelog/actions/workflows/ci.yml?query=branch%3Amain)
[![GHCR image release](https://img.shields.io/github/v/release/EastSun5566/vibelog?label=GHCR%20image&logo=docker)](https://github.com/EastSun5566/vibelog/pkgs/container/vibelog-app)
[![npm CLI version](https://img.shields.io/npm/v/%40vibelog/cli?label=npm%20CLI&logo=npm)](https://www.npmjs.com/package/@vibelog/cli)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Keep writing in HackMD. Publish a real blog.

VibeLog turns your public HackMD notes into a blog with full-text search, RSS,
a sitemap, `llms.txt`, and a Markdown copy of each post.

## Publish a blog

1. Open [VibeLog](https://vibelog.org) and enter your public HackMD username to preview a blog.
2. Sign in and verify ownership to claim the blog. Choose which notes to include.
3. Open the Studio to design your blog and preview every page, then select **Publish** on the
   dashboard to make it public.

Sync to bring in changes from HackMD. Your live blog updates when you publish, and you can
restore any earlier release from the dashboard.
See the [writer guide](https://vibelog.org/guide) for more on drafts, design, and publishing.

A design is a small set of templates and stylesheets. Edit them in the Studio, or ask the AI for
a new look: it changes the files on your draft, and you see the result in the preview before you
save. VibeLog checks every page and builds the pages, search index, and feeds when you publish.

### Use a coding agent

Select **Copy agent prompt** on [VibeLog](https://vibelog.org) and paste it into your coding agent.
Approve the requested access in your browser. Your agent updates your draft and publishes only
when you ask and have granted publishing access. See the [CLI guide](packages/cli/README.md).

## Self-host VibeLog

### Try it in one container

The `-aio` image runs PostgreSQL, the app and its worker in one container, with everything kept
on one volume. Pick a version from the
[image releases](https://github.com/EastSun5566/vibelog/pkgs/container/vibelog-app):

```sh
docker run -d --name vibelog --stop-timeout 30 -p 3000:3000 -v vibelog:/data \
  ghcr.io/eastsun5566/vibelog-app:VERSION-aio
```

Open `http://localhost:3000` and sign in with any email address. With no mail service set up, the
sign-in link is written to the container log (`docker logs vibelog`): anyone who can read the log
can sign in, so use this on your own machine only. Published blogs are served at
`http://<address>.localhost:3000` and previews at `http://preview.localhost:3000`; browsers
resolve `*.localhost` to your machine. Pass `-e OPENAI_API_KEY=…` (or another provider's key with
`VIBELOG_AI_PROVIDER` and `VIBELOG_AI_MODEL`) to use the AI designer.

To serve it on a domain, set `-e APP_ORIGIN=https://app.example.com`, put an HTTPS proxy in front
that routes the app host, `preview.` and `*.` of it to port 3000, and set `RESEND_API_KEY`,
`EMAIL_FROM` and `EMAIL_REPLY_TO` so sign-in links go by email. Back up the `/data` volume; it
holds the database, the published sites and the generated secrets. `--stop-timeout 30` gives
the processes time to stop cleanly; with Docker's default of 10 seconds, PostgreSQL may be killed
and recover its log at the next start.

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

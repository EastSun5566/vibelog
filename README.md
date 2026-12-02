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
3. Review your draft in the editor, then select **Publish** to make it public.

Sync to bring in changes from HackMD. Your live blog updates when you publish.
See the [writer guide](https://vibelog.org/guide) for more on drafts, design, and publishing.

Give the editor a design prompt to change the layout, fonts, and colors. AI proposes a design
specification. VibeLog checks it and builds the pages, search index, and feeds.

### Use a coding agent

Select **Copy agent prompt** on [VibeLog](https://vibelog.org) and paste it into your coding agent.
Approve the requested access in your browser. Your agent updates your draft and publishes only
when you ask and have granted publishing access. See the [CLI guide](packages/cli/README.md).

## Self-host VibeLog

[Download a versioned image](https://github.com/EastSun5566/vibelog/pkgs/container/vibelog-app)
for `linux/amd64` or `linux/arm64`. The self-host Compose file runs VibeLog with PostgreSQL and MinIO.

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

Open [the local app](http://app.localtest.me:3000). Read sign-in emails in
[Mailpit](http://localhost:8025).

Run `pnpm check` before submitting changes. To run the browser tests, install Chromium with
`pnpm exec playwright install chromium`, then run `pnpm test:e2e`.

## Packages

- [`@vibelog/cli`](packages/cli/README.md) connects coding agents to a VibeLog blog.
- [`@vibelog/core`](packages/core/README.md) imports HackMD notes and builds static blogs.
  The current public API is available under the npm `beta` tag.
- [`app`](packages/app) serves the editor and runs background jobs.
- [`edge`](packages/edge) routes requests to the right site.
- [`infra`](packages/infra) defines the hosted stack.

## License

[MIT](LICENSE)

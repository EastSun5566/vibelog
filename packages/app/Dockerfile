# syntax=docker/dockerfile:1

FROM node:26.12.1-bookworm-slim AS base

ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH

RUN npm install --global pnpm@12.15.0

WORKDIR /app

FROM base AS dependencies

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/app/package.json ./packages/app/package.json

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --filter @vibelog/app... --frozen-lockfile --store-dir=/pnpm/store

FROM dependencies AS build

COPY . .

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --filter @vibelog/app... build \
  && pnpm --filter @vibelog/app deploy --prod /runtime

# One container with PostgreSQL, the web process and the worker (`docker build --target aio`),
# for a demo or a single-node install. Defined before `runtime` so the default target is unchanged.
FROM postgres:17-bookworm AS aio

LABEL org.opencontainers.image.title="VibeLog (all in one)"
LABEL org.opencontainers.image.description="VibeLog with PostgreSQL in one container"
LABEL org.opencontainers.image.source="https://github.com/EastSun5566/vibelog"
LABEL org.opencontainers.image.licenses="MIT"

COPY --from=base /usr/local/bin/node /usr/local/bin/node

# Node's binary links libatomic, which the PostgreSQL image does not ship.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends libatomic1 \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 vibelog \
  && useradd --uid 1000 --gid vibelog --home-dir /app --no-create-home vibelog \
  && mkdir -p /data \
  && chown vibelog:vibelog /data

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV VIBELOG_DATA_DIR=/data

COPY --chown=vibelog:vibelog LICENSE ./LICENSE
COPY --chown=vibelog:vibelog --from=build /runtime ./

USER vibelog

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||'3000')+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

STOPSIGNAL SIGTERM
ENTRYPOINT []
CMD ["node", "dist/aio-main.js"]

FROM node:26.12.1-bookworm-slim AS runtime

LABEL org.opencontainers.image.title="VibeLog App"
LABEL org.opencontainers.image.description="Hosted HackMD blog publisher with an AI design studio"
LABEL org.opencontainers.image.source="https://github.com/EastSun5566/vibelog"
LABEL org.opencontainers.image.licenses="MIT"

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

COPY --chown=node:node LICENSE ./LICENSE
COPY --chown=node:node --from=build /runtime ./

# Where OBJECT_STORE=filesystem keeps sites in compose.selfhost.yml; a named volume mounted here
# takes this owner, so the node user can write to it.
RUN mkdir -p /var/lib/vibelog && chown node:node /var/lib/vibelog

USER node

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||'3000')+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

STOPSIGNAL SIGTERM
CMD ["node", "dist/web-main.js"]

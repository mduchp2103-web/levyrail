# syntax=docker/dockerfile:1
# LEV-005 deploy spec §2 (docs/lev-005/deploy-spec.md): the API (apps/api, Hono). One file per service because a
# Render Blueprint has no build-target field: Render builds the last stage of the file it is
# given, and `docker compose` builds the same file. Build from the repository root:
#   docker build -f infra/docker/api.Dockerfile -t levyrail-api:dev .
# The image runs TypeScript with tsx, installed from pnpm-lock.yaml with everything else (as a
# dependency of the infra package): the repository has no build step. The start command is `node`
# with tsx as a loader (`--import`), not the `tsx` command: that command is a parent process that
# stops the program 60 ms after a SIGTERM, and a busy process needs the time its own shutdown takes. Nothing secret is read at
# build time and no .env file enters the context (.dockerignore). The code in the image belongs to
# root and is read-only for the unprivileged user that runs it.

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS install
# Same version as the repository pins (checked by infra/test/docker.test.ts).
ARG PNPM_VERSION=10.28.0
ENV CI=true
RUN npm install --global --no-fund --no-audit pnpm@${PNPM_VERSION}
WORKDIR /app
COPY . .
# `infra...` brings the workspace packages the scripts of infra/ import (the release checks use
# @levyrail/contracts); the image carries the scripts it runs, not the tests, images or backup scripts.
RUN pnpm install --frozen-lockfile --prod --filter "@levyrail/api..." --filter "@levyrail/infra..." \
    && rm -rf infra/test infra/docker infra/backup infra/landing

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
ENV PATH=/app/infra/node_modules/.bin:$PATH
WORKDIR /app
COPY --from=install /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=install /app/node_modules ./node_modules
COPY --from=install /app/packages ./packages
COPY --from=install /app/apps/api ./apps/api
COPY --from=install /app/infra ./infra
USER node
CMD ["node", "--import", "/app/infra/node_modules/tsx/dist/loader.mjs", "apps/api/src/main.ts"]

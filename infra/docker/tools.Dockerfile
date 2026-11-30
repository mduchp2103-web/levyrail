# syntax=docker/dockerfile:1
# LEV-005 deploy spec §2 (docs/lev-005/deploy-spec.md): the one-off migration job (apps/migrate), and the probe (infra/alerts, started with another command); the seed joins it in a later PR. One file per service because a
# Render Blueprint has no build-target field: Render builds the last stage of the file it is
# given, and `docker compose` builds the same file. Build from the repository root:
#   docker build -f infra/docker/tools.Dockerfile -t levyrail-tools:dev .
# The image runs TypeScript with tsx: the repository has no build step. Nothing secret is read at
# build time and no .env file enters the context (.dockerignore).

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS install
# Same versions as the repository pins (checked by infra/test/docker.test.ts).
ARG PNPM_VERSION=10.28.0
ARG TSX_VERSION=4.23.15
ENV CI=true
RUN npm install --global --no-fund --no-audit pnpm@${PNPM_VERSION} tsx@${TSX_VERSION}
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@levyrail/migrate..." --filter "@levyrail/infra..."

FROM ${NODE_IMAGE}
ARG TSX_VERSION=4.23.15
ENV NODE_ENV=production
RUN npm install --global --no-fund --no-audit tsx@${TSX_VERSION}
WORKDIR /app
COPY --from=install --chown=node:node /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=install --chown=node:node /app/node_modules ./node_modules
COPY --from=install --chown=node:node /app/packages ./packages
COPY --from=install --chown=node:node /app/apps/migrate ./apps/migrate
COPY --from=install --chown=node:node /app/infra ./infra
USER node
CMD ["tsx", "apps/migrate/src/main.ts"]

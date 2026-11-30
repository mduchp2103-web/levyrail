# syntax=docker/dockerfile:1
# LEV-005 deploy spec §2 (docs/lev-005/deploy-spec.md): one Dockerfile for `docker compose`
# (issue #176) and for Render. Build from the repository root, e.g.
#   docker build -f infra/docker/Dockerfile --target worker -t levyrail-worker:dev .
# Targets: `worker` and `tools` (the migration job; the seed and the probe join it in later PRs).
# The images run TypeScript with tsx: the repository has no build step.
# Nothing secret is read at build time and no .env file enters the context (.dockerignore).

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS base
# Same versions as the repository pins (checked by infra/test/docker.test.ts).
ARG PNPM_VERSION=10.28.0
ARG TSX_VERSION=4.23.15
ENV CI=true
RUN npm install --global --no-fund --no-audit pnpm@${PNPM_VERSION} tsx@${TSX_VERSION}
WORKDIR /app

# ---- worker
FROM base AS worker-install
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@levyrail/worker..."

FROM base AS worker
ENV NODE_ENV=production
COPY --from=worker-install --chown=node:node /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=worker-install --chown=node:node /app/node_modules ./node_modules
COPY --from=worker-install --chown=node:node /app/packages ./packages
COPY --from=worker-install --chown=node:node /app/apps/worker ./apps/worker
USER node
CMD ["tsx", "apps/worker/src/main.ts"]

# ---- tools: the one-off migration job (apps/migrate)
FROM base AS tools-install
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@levyrail/migrate..."

FROM base AS tools
ENV NODE_ENV=production
COPY --from=tools-install --chown=node:node /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=tools-install --chown=node:node /app/node_modules ./node_modules
COPY --from=tools-install --chown=node:node /app/packages ./packages
COPY --from=tools-install --chown=node:node /app/apps/migrate ./apps/migrate
USER node
CMD ["tsx", "apps/migrate/src/main.ts"]

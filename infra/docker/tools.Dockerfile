# syntax=docker/dockerfile:1
# LEV-005 deploy spec §2 (docs/lev-005/deploy-spec.md): the one-off migration job (apps/migrate), and the scripts of infra/ that run in the same image (the demo seed; the probe and the
# backup tools have their own images or commands). One file per service because a
# Render Blueprint has no build-target field: Render builds the last stage of the file it is
# given, and `docker compose` builds the same file. Build from the repository root:
#   docker build -f infra/docker/tools.Dockerfile -t levyrail-tools:dev .
# The image runs TypeScript with tsx, installed from pnpm-lock.yaml with everything else (as a
# dependency of the infra package): the repository has no build step. The start command is `node`
# with tsx as a loader (`--import`), not the `tsx` command (F16-51): the program is the process
# that gets a SIGTERM. Nothing secret is read at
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
RUN pnpm install --frozen-lockfile --prod --filter "@levyrail/migrate..." --filter "@levyrail/infra" \
    && rm -rf infra/test infra/docker infra/backup infra/landing

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
ENV PATH=/app/infra/node_modules/.bin:$PATH
WORKDIR /app
COPY --from=install /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=install /app/node_modules ./node_modules
COPY --from=install /app/packages ./packages
COPY --from=install /app/apps/migrate ./apps/migrate
COPY --from=install /app/infra ./infra
USER node
CMD ["node", "--import", "/app/infra/node_modules/tsx/dist/loader.mjs", "apps/migrate/src/main.ts"]

# syntax=docker/dockerfile:1
# Install spec §3.0 and §6 step 2 (docs/debut/install-spec.md): the remote MCP over HTTP
# (packages/mcp-server, entry http-main.ts). It receives an agent key in a header and forwards it to
# the API, which verifies it; it holds no key, no database login and no secret, so this image has
# none either. It lives outside infra/docker because that directory is one file per app of apps/. A
# Render Blueprint has no build-target field: Render builds the last stage of the file it is given.
# Build from the repository root:
#   docker build -f infra/mcp/Dockerfile -t levyrail-mcp:dev .
# The image runs TypeScript with tsx, installed from pnpm-lock.yaml with everything else (as a
# dependency of the infra package): the repository has no build step. The start command is `node`
# with tsx as a loader (`--import`), not the `tsx` command: that command is a parent process that
# stops the program 60 ms after a SIGTERM, and a busy process needs the time its own shutdown takes. Nothing secret is read at
# build time and no .env file enters the context (.dockerignore). The code in the image belongs to
# root and is read-only for the unprivileged user that runs it.

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS install
# Same version as the repository pins (checked by infra/test/mcp-image.test.ts).
ARG PNPM_VERSION=10.28.0
ENV CI=true
RUN npm install --global --no-fund --no-audit pnpm@${PNPM_VERSION}
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@levyrail/mcp-server..." --filter "@levyrail/infra"

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
ENV PATH=/app/infra/node_modules/.bin:$PATH
WORKDIR /app
COPY --from=install /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=install /app/node_modules ./node_modules
COPY --from=install /app/packages ./packages
COPY --from=install /app/infra/package.json ./infra/package.json
COPY --from=install /app/infra/node_modules ./infra/node_modules
USER node
CMD ["node", "--import", "/app/infra/node_modules/tsx/dist/loader.mjs", "packages/mcp-server/src/http-main.ts"]

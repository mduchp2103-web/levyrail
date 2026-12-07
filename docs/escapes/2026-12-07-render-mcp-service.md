# 2026-12-07: two pinned lists of render-blueprint.test.ts gain the MCP service

Not an escape (no bug): a record under hard rule 9, because a merged test was edited.

- **What changed.** `infra/test/render-blueprint.test.ts`, two lines added and nothing removed:
  the list of services ("the services are the ones of the spec") gains `["levyrail-mcp", "web",
"docker"]` after the worker, and the map of Dockerfiles ("each service builds from its own
  Dockerfile") gains `"levyrail-mcp": "./infra/mcp/Dockerfile"`. No existing expectation was
  loosened.
- **Why.** The remote MCP service of install spec §3.0 is a new service of the Blueprint; both
  lists are exact on purpose, so adding a service fails them until it is named.
- **Where the new service is tested.** `infra/test/render-mcp.test.ts` (what the Blueprint gives it)
  and `infra/test/mcp-image.test.ts` (the image). Its Dockerfile is in `infra/mcp/`, not
  `infra/docker/`, because `docker.test.ts` pins that directory to one file per app of `apps/`.
- Own commit, named lines only, as the working agreement asks.

# ADR-002 — Dashboard stack

**Status:** Proposed · **Tickets:** LEV-005 and LEV-006 · **Owner:** Codex · **Reviewer:** Claude

## Context

LEV-005 delivers the portfolio dashboard and a public receipt for a verified WordPress workflow. The same dashboard must serve multiple customers in the free beta. LEV-006 supplies session authentication, membership and invitations.

## Decision

- Use React, Vite and TypeScript for a single-page dashboard in `apps/web` within the existing pnpm workspace. Start implementation after LEV-002b publishes its OpenAPI contract.
- Generate a typed client from the checked-in OpenAPI schema. Pin the generator version and use a repeatable generation command. Keep handwritten request configuration in a small wrapper. Contract changes go through the owner of the API and contracts.
- Serve the web and API under one origin for authenticated flows. Use server-issued, secure, HTTP-only session cookies when LEV-006 lands. The API owns session validation, CSRF protection for writes, membership, tenant scope and approver identity. LEV-005 needs a server-authenticated human approval flow consistent with the then-current API contract. Keep credentials on the server and resolve the exact pre-session flow before implementation.
- Treat the selected client, action and site as navigation state. The API verifies access on every request. Clear cached tenant-scoped responses when identity or tenant changes. Display authorization, execution, verification and cost independently.
- Use a dedicated public receipt route whose API returns an allowlisted projection. Show public evidence and the selected article URL. Exclude private content, credentials and private actor details at the API boundary.
- Read deployment configuration from environment variables. Browser-visible Vite configuration contains only public values. API, worker and credential resolution remain server responsibilities.

## Alternatives considered

- Server-rendered React would give the public receipt a readily indexable page. The portfolio needs a shareable link and the signed-in dashboard needs interactive state, so an SPA provides one deployment model for the initial scope. Revisit server rendering if public receipts need search indexing or social previews.
- Hono-rendered pages would reuse the server stack, with tighter coupling between dashboard delivery and API implementation. The generated-client boundary gives the two owners independent, testable release surfaces.

## Acceptance

- LEV-005 shows the approved snapshot, decision history, each receipt status and the public projection. Exercise two tenants and two sites in dashboard coverage, including a tenant switch during a pending fetch. A stale response cannot appear in the newly selected tenant.
- LEV-006 exercises authorized approval, session expiry, membership changes and invitation flows. Direct navigation to a resource outside the current scope yields the API's access-denial response.
- The signed-out public receipt displays the approved projection. The dashboard build and browser requests contain no CMS or model credentials.

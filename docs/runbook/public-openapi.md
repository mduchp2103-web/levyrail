# Runbook: the public OpenAPI document (`GET /openapi.json`)

Route: `apps/api/src/routes/openapi-public.ts`. Contract: api-spec §6.6h. Owner: C2.

- **What it serves:** the live projection of the document built from the deployed commit, built once
  when the API starts. It needs no credential, reads no table and sets no cookie.
- **Check after a deploy:** `curl -s https://api.levyrail.com/openapi.json | head -c 300` answers
  `200` and starts with `{"openapi":"3.1`. It is cached for 5 minutes.
- **`503` with `Retry-After: 5`:** the shared start-up check or the per-IP limiter, as for every
  public route (see `anchor-wallets.md`). It is not a fault of the document.
- **The API does not start, with `public OpenAPI: … is internal`:** a contract change made a
  kept operation reach a schema marked `x-levyrail-status: internal` outside a `oneOf` or `anyOf`.
  This is a contract bug, not an infrastructure fault: roll back to the previous commit (Render →
  Deploy a specific commit), and tell C3, who owns the contract. CI catches it first
  (`apps/api/test/openapi-public.test.ts`).

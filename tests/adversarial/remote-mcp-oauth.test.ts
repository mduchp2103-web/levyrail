import { describe, it } from "vitest";

// ADR-011a is merged as a contract. Enable the cases when the corresponding
// OAuth operations are marked implemented in apps/api/openapi.json.
describe("remote MCP OAuth (ADR-011a, #1253)", () => {
  it.todo("#1253 rejects invalid, missing, reused or expired authorization request state");
  it.todo("#1253 requires an S256 challenge and rejects a mismatched PKCE verifier");
  it.todo("#1253 accepts only the exact registered redirect URI");
  it.todo("#1253 rejects code reuse and revokes the grant's issued tokens");
  it.todo("#1253 binds grants to the resource, scope and tenant approved by the person");
  it.todo("#1253 registration confers no tenant authority");
  it.todo("#1253 rejects refresh with the wrong client without revoking the valid grant");
  it.todo("#1253 revokes the grant when an already rotated refresh token is reused");
  it.todo("#1253 enforces the two-hop delegation limit");
  it.todo("#1253 connects through browser consent without asking the person to paste a key");
});

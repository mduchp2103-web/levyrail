import { describe, it } from "vitest";

// Enable each case once its OAuth operations are implemented in apps/api/openapi.json.
describe("remote MCP OAuth (ADR-011a, #1253)", () => {
  // ADR-011a §2.2–2.4 and §6. The MCP client owns callback state validation.
  it.todo("#1253 publishes discovery metadata and points a 401 at resource_metadata");
  it.todo("#1253 rejects a missing state and echoes the original state after redirect validation");
  it.todo("#1253 the MCP client rejects a missing, mismatched, replayed or expired callback state");
  it.todo("#1253 accepts only the exact registered redirect URI");
  it.todo("#1253 permits a CIMD redirect on another host only if it is listed");
  it.todo("#1253 requires S256 and rejects missing or mismatched PKCE proofs");
  it.todo("#1253 refuses a consent decision after the session switches client");
  it.todo("#1253 builds the consent redirect from stored values under the unchanged CSP");
  it.todo("#1253 registration confers no tenant authority");

  // ADR-011a §2.5–2.7 and §6.
  it.todo("#1253 rejects code reuse and revokes the grant's issued tokens");
  it.todo("#1253 refuses authorization for another resource and rejects tokens bound to it");
  it.todo("#1253 binds grants to the scopes and tenant approved by the person");
  it.todo("#1253 denies action reads and grant revocation across tenants");
  it.todo("#1253 rejects a token combined with a session cookie");
  it.todo("#1253 rejects refresh with the wrong client without revoking the valid grant");
  it.todo("#1253 revokes the grant when an already rotated refresh token is reused");
  it.todo("#1253 revocation, departure, lock, agent deletion and erasure invalidate access");
  it.todo("#1253 erasure removes grants, codes and tokens");
  it.todo("#1253 refuses public API access without a valid MCP proof for the token and body");
  it.todo("#1253 refuses approval decisions authenticated by an OAuth token");
  it.todo("#1253 gives a sandbox grant the same restrictions as a sandbox key");
  it.todo("#1253 applies platform-address rate limiting at the configured ceiling");

  // Lượt 10 also requires the deployed proxy chain to stay within two trusted hops.
  it.todo("#1253 only trusts client-address forwarding across the two configured proxy hops");
  it.todo("#1253 connects using the MCP SDK browser consent flow without a pasted key");
});

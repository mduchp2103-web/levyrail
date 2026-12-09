import type { AgentPrincipal, VerifiedApiKey } from "@levyrail/db";

/**
 * The agent principal of a request: the tenant, the agent and the kind of the key, all from the
 * credential and never from the body (hard rule 2; ADR-014 §2.1). Every route that acts for an
 * agent builds its principal here, so that none can forget the key's kind: a sandbox key that
 * came through as a real one would read its agent's real actions (ADR-014 §2.3).
 */
export const agentPrincipal = (key: VerifiedApiKey, agentId: string): AgentPrincipal => ({
  orgId: key.orgId,
  agentId,
  ...(key.sandbox === true ? { sandbox: true } : {}),
});

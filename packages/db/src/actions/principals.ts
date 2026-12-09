/** Who is calling, as read from the credential (never from the request body). */
export interface AgentPrincipal {
  readonly orgId: string;
  readonly agentId: string;
  /** The key is a sandbox key (ADR-014 §2.1); absent means a real key. */
  readonly sandbox?: boolean;
}

export interface UserPrincipal {
  readonly orgId: string;
  readonly userId: string;
}

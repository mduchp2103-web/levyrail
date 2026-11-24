/** The CMS ports live in @levyrail/contracts (CmsReader, CmsWriter, CmsSiteRef, CmsPost). */

/** Who is calling, as read from the credential (never from the request body). */
export interface AgentPrincipal {
  readonly orgId: string;
  readonly agentId: string;
}

export interface UserPrincipal {
  readonly orgId: string;
  readonly userId: string;
}

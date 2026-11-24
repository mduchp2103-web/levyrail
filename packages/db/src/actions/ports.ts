/** What the action layer needs from a CMS: a read of one post by id (adapter in LEV-003). */
export interface CmsDraft {
  readonly status: string;
  /** Version marker of the stored post (WordPress `modified_gmt`). */
  readonly version: string;
  readonly title: string;
  readonly content: string;
}

export interface CmsReader {
  readDraft(
    site: { readonly id: string; readonly baseUrl: string },
    postId: string,
  ): Promise<CmsDraft>;
}

/** Who is calling, as read from the credential (never from the request body). */
export interface AgentPrincipal {
  readonly orgId: string;
  readonly agentId: string;
}

export interface UserPrincipal {
  readonly orgId: string;
  readonly userId: string;
}

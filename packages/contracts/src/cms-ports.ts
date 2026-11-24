/**
 * Ports between the action core (Claude) and CMS adapters (Codex: packages/cms-wordpress,
 * packages/wordpress-fake). ADR-001 §6–§8, blueprint §3–§4.
 *
 * Rules every adapter follows:
 * - Multi-tenant: every call names the site; credentials come from `credentialRef`, resolved
 *   on the server, never from the agent (CLAUDE.md rules 2, 16).
 * - `publishPost` makes exactly ONE write request and never retries it (CLAUDE.md rule 5).
 *   If the outcome cannot be known (timeout, connection lost after sending, ambiguous 5xx), it
 *   returns `unknown`; the caller recovers by reading, never by writing again.
 * - Title and content are compared with `normalizeText` / `cmsContentHash` from this package.
 */

/** A CMS site as the adapter needs it. */
export interface CmsSiteRef {
  readonly id: string;
  /** `https://…` root of the site; the adapter builds API URLs from it. */
  readonly baseUrl: string;
  /** Name of the server-side secret holding the site's credential (e.g. Application Password). */
  readonly credentialRef: string;
}

/** One post read back from the CMS by id, with the edit context (raw title and content). */
export interface CmsPost {
  readonly postId: string;
  /** CMS status, e.g. `draft`, `publish`. */
  readonly status: string;
  /** Version marker of the stored post (WordPress `modified_gmt`). */
  readonly version: string;
  readonly title: string;
  readonly content: string;
  /** Public URL as reported by the CMS now (changes when a draft is published). */
  readonly link: string;
}

export interface CmsReader {
  /** Reads one post by id. Throws only when the read itself failed (network, auth, 404). */
  readPost(site: CmsSiteRef, postId: string): Promise<CmsPost>;
}

export interface CmsPublishRequest {
  readonly postId: string;
  readonly title: string;
  readonly content: string;
}

export type CmsWriteResult =
  /** The CMS confirmed the update; `post` is what it returned. */
  | { readonly kind: "succeeded"; readonly post: CmsPost }
  /** The CMS certainly did not write (e.g. 4xx before any change, connection refused). */
  | { readonly kind: "failed"; readonly errorClass: string; readonly httpStatus: number | null }
  /** The request may have been applied: timeout, reset after sending, ambiguous 5xx. */
  | { readonly kind: "unknown"; readonly reason: string };

export interface CmsWriter {
  /** Updates the post to the given title/content with status `publish`. One request, no retry. */
  publishPost(site: CmsSiteRef, request: CmsPublishRequest): Promise<CmsWriteResult>;
}

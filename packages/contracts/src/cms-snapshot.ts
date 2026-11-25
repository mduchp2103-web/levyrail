import { jcsSha256 } from "./jcs.js";

/**
 * Text as it is hashed and compared (ADR-001 §7): Unicode NFC, line endings LF. The same function
 * is used for the approval snapshot and for the CMS read-back, so both sides compare equal.
 */
export const normalizeText = (s: string): string => s.normalize("NFC").replace(/\r\n?/g, "\n");

export const CMS_PUBLISH_SCHEMA = "levyrail.cms_publish.v1";

/** The fields an approver sees and the worker publishes (ADR-001 §7, blueprint §5.1). */
export interface CmsPublishSnapshot {
  readonly schema: typeof CMS_PUBLISH_SCHEMA;
  readonly action_type: "cms.publish_post";
  readonly org_id: string;
  readonly client_id: string;
  readonly agent_id: string;
  readonly site_id: string;
  readonly post_id: string;
  readonly draft_version: string;
  readonly title: string;
  readonly content: string;
  readonly expires_at: string;
}

export type CmsPublishInput = Omit<CmsPublishSnapshot, "schema" | "action_type" | "client_id">;

/** Builds the normalised snapshot and its hash (sha256 of the RFC 8785 JSON). */
export function cmsPublishSnapshot(input: CmsPublishInput): {
  snapshot: CmsPublishSnapshot;
  hash: string;
} {
  const snapshot: CmsPublishSnapshot = {
    schema: CMS_PUBLISH_SCHEMA,
    action_type: "cms.publish_post",
    org_id: input.org_id,
    client_id: input.org_id,
    agent_id: input.agent_id,
    site_id: input.site_id,
    post_id: input.post_id,
    draft_version: input.draft_version,
    title: normalizeText(input.title),
    content: normalizeText(input.content),
    expires_at: input.expires_at,
  };
  return { snapshot, hash: jcsSha256(snapshot) };
}

/** Hash of title and body only, to compare with what the CMS holds after publishing. */
export const cmsContentHash = (title: string, content: string): string =>
  jcsSha256({ title: normalizeText(title), content: normalizeText(content) });

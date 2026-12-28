import { jcsSha256 } from "./jcs.js";

/** The most combining marks in a row a text may hold. No written language comes near it. */
export const MAX_MARKS_IN_A_ROW = 64;

/** The two halfwidth sound marks are no marks to Unicode, but NFKC turns them into marks. */
const MARK = /^[\p{M}\uff9e\uff9f]$/u;

/** Up to this length a text is always normalised: the work is small. */
const ALWAYS_NORMALIZED = 10_000;

/**
 * Whether `s` holds more than `MAX_MARKS_IN_A_ROW` combining marks in a row. Normalising takes the
 * square of such a run, so ask this first. One pass over the characters: a pattern with a count
 * (`\p{M}{65}`) starts again at every mark.
 */
export function tooManyMarks(s: string): boolean {
  let run = 0;
  for (const c of s) {
    if (c < "\u0300" || !MARK.test(c)) run = 0;
    else if (++run > MAX_MARKS_IN_A_ROW) return true;
  }
  return false;
}

/**
 * Text as it is hashed and compared (ADR-001 §7): Unicode NFC, line endings LF. The same function
 * is used for the approval snapshot and for the CMS read-back, so both sides compare equal. A long
 * text with too many marks in a row keeps its characters as they are; no proposal may bring one.
 */
export const normalizeText = (s: string): string => {
  const text = s.replace(/\r\n?/g, "\n"); // first, so that the length is the result's own
  return text.length > ALWAYS_NORMALIZED && tooManyMarks(text) ? text : text.normalize("NFC");
};

/**
 * Whether a proposal may bring `s`: not too many marks in a row, neither as sent nor in NFC, where
 * one mark can become two. So a stored text always passes again.
 */
export const marksInLimit = (s: string): boolean =>
  !tooManyMarks(s) && !tooManyMarks(s.normalize("NFC"));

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

export const CMS_UNPUBLISH_SCHEMA = "levyrail.cms_unpublish.v1";

/**
 * The undo of a published post (ADR-020 §2.4, §3.1, §3.2): what the approver sees and what the
 * worker unpublishes. The target is the original's last stored evidence, never a new read and
 * never the request: `expected_version` is the post's `modified_gmt` from the original's
 * independent read, which the executor must find again before it unpublishes (otherwise the
 * undo is INVALIDATED). The post's text is not part of it: the undo changes the status only.
 */
export interface CmsUnpublishSnapshot {
  readonly schema: typeof CMS_UNPUBLISH_SCHEMA;
  readonly action_type: "cms.unpublish_post";
  readonly org_id: string;
  readonly client_id: string;
  readonly agent_id: string;
  readonly site_id: string;
  readonly post_id: string;
  readonly undoes_action_id: string;
  /** The approval of the original was bound to this hash (rule 4). */
  readonly original_snapshot_hash: string;
  readonly expected_version: string;
  /** The target's last known state, from the original's stored evidence (§2.4). */
  readonly target_state: {
    readonly status: string;
    readonly modified_gmt: string;
    readonly content_hash: string;
  };
  /** The proposer's own words for the approver (§3.5), or null. */
  readonly summary: string | null;
  readonly expires_at: string;
}

export type CmsUnpublishInput = Omit<
  CmsUnpublishSnapshot,
  "schema" | "action_type" | "client_id" | "expected_version"
>;

/** Builds the undo's snapshot and its hash; `expected_version` is the evidence's version. */
export function cmsUnpublishSnapshot(input: CmsUnpublishInput): {
  snapshot: CmsUnpublishSnapshot;
  hash: string;
} {
  const snapshot: CmsUnpublishSnapshot = {
    schema: CMS_UNPUBLISH_SCHEMA,
    action_type: "cms.unpublish_post",
    org_id: input.org_id,
    client_id: input.org_id,
    agent_id: input.agent_id,
    site_id: input.site_id,
    post_id: input.post_id,
    undoes_action_id: input.undoes_action_id,
    original_snapshot_hash: input.original_snapshot_hash,
    expected_version: input.target_state.modified_gmt,
    target_state: {
      status: input.target_state.status,
      modified_gmt: input.target_state.modified_gmt,
      content_hash: input.target_state.content_hash,
    },
    summary: input.summary === null ? null : normalizeText(input.summary),
    expires_at: input.expires_at,
  };
  return { snapshot, hash: jcsSha256(snapshot) };
}

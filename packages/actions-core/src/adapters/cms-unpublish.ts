import {
  CMS_UNPUBLISH_SCHEMA,
  type CmsPost,
  type CmsReader,
  type CmsSiteRef,
  type CmsUnpublishSnapshot,
  type CmsWriteResult,
  type CmsWriter,
  cmsContentHash,
} from "@levyrail/contracts";
import {
  type Adapter,
  type AdapterContext,
  AdapterPayloadError,
  type AnySnapshot,
} from "../adapter.js";

/** What the worker supplies, as for a publish: the stored site and the CMS reader and writer. */
export interface CmsUnpublishPorts {
  readonly cms_site: CmsSiteRef;
  readonly cms_writer: CmsWriter;
  readonly cms_reader: CmsReader;
}

const isUnpublish = (s: AnySnapshot): s is CmsUnpublishSnapshot =>
  s.schema === CMS_UNPUBLISH_SCHEMA;

const str = (v: unknown): v is string => typeof v === "string" && v !== "";

/**
 * The snapshot and the ports of one call, or null when the call cannot be made: another
 * snapshot schema, a context of another org than the snapshot's, a site that is not the
 * snapshot's, or a missing port (a writer without `unpublishPost` included). Checked before
 * anything is sent.
 */
function usable(
  ctx: AdapterContext,
  need: "cms_writer" | "cms_reader",
): { snapshot: CmsUnpublishSnapshot; ports: CmsUnpublishPorts } | null {
  const snapshot = ctx.snapshot;
  if (!isUnpublish(snapshot) || snapshot.org_id !== ctx.org_id) return null;
  // Runtime checks: the ports come from the caller's wiring, whatever their static type says.
  const ports = ctx.ports as { readonly [K in keyof CmsUnpublishPorts]?: unknown };
  const site = ports.cms_site as Partial<CmsSiteRef> | null | undefined;
  if (typeof site !== "object" || site === null) return null;
  if (!str(site.id) || !str(site.baseUrl) || !str(site.credentialRef)) return null;
  if (site.id !== snapshot.site_id) return null;
  const port = ports[need] as Partial<CmsWriter & CmsReader> | null | undefined;
  if (typeof port !== "object" || port === null) return null;
  const fn = need === "cms_writer" ? port.unpublishPost : port.readPost;
  if (typeof fn !== "function") return null;
  return { snapshot, ports: ports as CmsUnpublishPorts };
}

const MISCONFIGURED = "adapter_misconfigured";

/**
 * `cms.unpublish_post`, the undo of `cms.publish_post` (ADR-020 §3.2): the post goes back to
 * `draft`, its text untouched. Managed only. Levyrail builds its snapshot from the original and
 * its evidence (`proposeUndo`); no request payload is ever prepared into one (§3.1).
 */
export const cmsUnpublishAdapter: Adapter = {
  types: ["cms.unpublish_post"],
  modes: ["managed"],
  capabilities: { execute: true, observe: true, verify: true, report_cost: false },
  undo_only: true,

  /**
   * An undo is proposed only as an undo (§3.1): never from a payload. This throw alone does not
   * give the API's `422 invalid_payload` / `undo_only_type`: the registry refuses a managed-only
   * type in delegated mode before `prepare` runs, so the propose route is to ask `registry.undoOnly` first
   * (ADR-020 §6 item 5, amendment A1).
   */
  prepare: () => {
    throw new AdapterPayloadError("undo_only_type", "$");
  },

  estimate: () => ({ state: "not_applicable", note: "no_per_publish_fee" }),

  /** The REST read only: an unpublished post has no public page to check (§3.2). */
  verification_plan: (snapshot) =>
    isUnpublish(snapshot)
      ? [{ check: "rest_readback", params: { post_id: snapshot.post_id } }]
      : [],

  /**
   * Exactly one write, never retried (hard rule 5), and only step D3 of a dispatch: the caller
   * has read the post and found the snapshot's `expected_version` (otherwise INVALIDATED),
   * committed the attempt, and checked its claim again, with no transaction open.
   */
  execute: async (ctx) => {
    const call = usable(ctx, "cms_writer");
    // Nothing was sent, so "failed" is true.
    if (call === null) return { kind: "failed", code: MISCONFIGURED };
    const { snapshot, ports } = call;
    const writer = ports.cms_writer;
    // `usable` checked it already; repeated for the type only.
    if (writer.unpublishPost === undefined) return { kind: "failed", code: MISCONFIGURED };
    let result: CmsWriteResult;
    try {
      result = await writer.unpublishPost(ports.cms_site, { postId: snapshot.post_id });
    } catch {
      // Only the writer can prove that nothing was written; nothing of its error is kept.
      result = { kind: "unknown", reason: "adapter_error" };
    }
    if (result.kind === "succeeded")
      return { kind: "succeeded", external_action_id: snapshot.post_id, detail: result };
    if (result.kind === "failed")
      return { kind: "failed", code: result.errorClass, detail: result };
    return { kind: "unknown", code: result.reason, detail: result };
  },

  /**
   * One read; never a write. Present: the post is a draft with the text the undo found, at a
   * version other than the one it found (a write moves `modified_gmt`). Anything else is not seen.
   * This settles an unknown execution only; it is not verification, which also needs the change
   * after the undo's token (§3.2, the read-back).
   */
  observe_result: async (ctx) => {
    const call = usable(ctx, "cms_reader");
    if (call === null) return { kind: "inconclusive", code: MISCONFIGURED };
    const { snapshot, ports } = call;
    let post: CmsPost;
    try {
      post = await ports.cms_reader.readPost(ports.cms_site, snapshot.post_id);
    } catch {
      return { kind: "inconclusive", code: "read_failed" };
    }
    const contentHash = cmsContentHash(post.title, post.content);
    // Ids, states and times only (§3.2): no URL, no text.
    const evidence = {
      post_id: snapshot.post_id,
      status: post.status,
      version: post.version,
      content_hash: contentHash,
    };
    const present =
      post.status === "draft" &&
      contentHash === snapshot.target_state.content_hash &&
      post.version !== snapshot.expected_version;
    return present
      ? { kind: "present", evidence, external_action_id: snapshot.post_id, detail: post }
      : { kind: "not_seen", evidence, detail: post };
  },
};

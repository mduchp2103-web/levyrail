import {
  CMS_PUBLISH_SCHEMA,
  type CmsPost,
  type CmsPublishSnapshot,
  type CmsReader,
  type CmsSiteRef,
  type CmsWriteResult,
  type CmsWriter,
  type Json,
  cmsContentHash,
  normalizeText,
} from "@levyrail/contracts";
import {
  type Adapter,
  type AdapterContext,
  AdapterPayloadError,
  type AnySnapshot,
} from "../adapter.js";

/** Closed list (docs/lev-013/spec.md §6.1). */
export const CMS_PUBLISH_ERROR_CODES = ["unknown_field", "missing_field", "invalid_field"] as const;
export type CmsPublishErrorCode = (typeof CMS_PUBLISH_ERROR_CODES)[number];

/** What the worker supplies: the stored site of the action, and the CMS reader and writer. */
export interface CmsPublishPorts {
  readonly cms_site: CmsSiteRef;
  readonly cms_writer: CmsWriter;
  readonly cms_reader: CmsReader;
}

const FIELDS = ["site_id", "post_id", "draft_version", "title", "content"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fail = (code: CmsPublishErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

const isCmsSnapshot = (s: AnySnapshot): s is CmsPublishSnapshot => s.schema === CMS_PUBLISH_SCHEMA;

const isFn = (v: unknown): boolean => typeof v === "function";
const str = (v: unknown): v is string => typeof v === "string" && v !== "";

/**
 * The snapshot and the ports of one call, or null when the call cannot be made: another
 * snapshot schema, a context of another org than the snapshot's, a site that is not the
 * snapshot's, or a port that is missing. Checked before anything is sent.
 */
function usable(
  ctx: AdapterContext,
  need: "cms_writer" | "cms_reader",
): { snapshot: CmsPublishSnapshot; ports: CmsPublishPorts } | null {
  const snapshot = ctx.snapshot;
  if (!isCmsSnapshot(snapshot) || snapshot.org_id !== ctx.org_id) return null;
  // Runtime checks: the ports come from the caller's wiring, whatever their static type says.
  const ports = ctx.ports as { readonly [K in keyof CmsPublishPorts]?: unknown };
  const site = ports.cms_site as Partial<CmsSiteRef> | null | undefined;
  if (typeof site !== "object" || site === null) return null;
  if (!str(site.id) || !str(site.baseUrl) || !str(site.credentialRef)) return null;
  if (site.id !== snapshot.site_id) return null;
  const port = ports[need] as Partial<CmsWriter & CmsReader> | null | undefined;
  if (typeof port !== "object" || port === null) return null;
  if (need === "cms_writer" ? !isFn(port.publishPost) : !isFn(port.readPost)) return null;
  return { snapshot, ports: ports as CmsPublishPorts };
}

const MISCONFIGURED = "adapter_misconfigured";

/**
 * `cms.publish_post`: WordPress wrapped, not rewritten (ADR-006 §2.4). Managed only. The CMS
 * code, its ports and its tests stay in `packages/cms-wordpress`; this maps them onto the
 * adapter interface. `detail` carries the port's own result for `publish_attempts`.
 */
export const cmsPublishAdapter: Adapter = {
  types: ["cms.publish_post"],
  modes: ["managed"],
  capabilities: { execute: true, observe: true, verify: true, report_cost: false },

  prepare: (payload) => {
    const given: unknown = payload;
    if (typeof given !== "object" || given === null || Array.isArray(given))
      return fail("invalid_field", "$");
    const o = given as { readonly [key: string]: Json };
    for (const k of Object.keys(o))
      if (!(FIELDS as readonly string[]).includes(k)) fail("unknown_field", `$.${k}`);
    const text = (k: (typeof FIELDS)[number], allowEmpty: boolean): string => {
      if (!Object.hasOwn(o, k)) return fail("missing_field", `$.${k}`);
      const v = o[k];
      if (typeof v !== "string" || (!allowEmpty && v === ""))
        return fail("invalid_field", `$.${k}`);
      return v;
    };
    const siteId = text("site_id", false);
    if (!UUID.test(siteId)) fail("invalid_field", "$.site_id");
    return {
      payload_schema: CMS_PUBLISH_SCHEMA,
      payload: {
        site_id: siteId,
        post_id: text("post_id", false),
        draft_version: text("draft_version", false),
        // The one normalisation of the approved snapshot (cmsPublishSnapshot).
        title: normalizeText(text("title", true)),
        content: normalizeText(text("content", true)),
      },
      // The site's address is not part of the approved snapshot.
      target: null,
    };
  },

  estimate: () => ({ state: "not_applicable", note: "no_per_publish_fee" }),

  verification_plan: (snapshot) =>
    isCmsSnapshot(snapshot)
      ? [
          { check: "rest_readback", params: { post_id: snapshot.post_id } },
          { check: "public_url", params: {} },
        ]
      : [],

  /**
   * Exactly one write, never retried (hard rule 5). This is only step D3 of a dispatch. The
   * caller keeps every safeguard around it (ADR-001a, ADR-001c): the draft is read and its
   * version compared with the approved snapshot first (rule 4: a change is INVALIDATED), the
   * attempt is committed **before** this call, the job's claim is checked again right before
   * it, and no transaction is open while it runs. `detail` goes to the attempt record only.
   */
  execute: async (ctx) => {
    const call = usable(ctx, "cms_writer");
    // Nothing was sent, so "failed" is true.
    if (call === null) return { kind: "failed", code: MISCONFIGURED };
    const { snapshot, ports } = call;
    let result: CmsWriteResult;
    try {
      result = await ports.cms_writer.publishPost(ports.cms_site, {
        postId: snapshot.post_id,
        title: snapshot.title,
        content: snapshot.content,
      });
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

  /** One read; never a write. */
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
    // No URL, no text: the link may carry a preview token, and the text is the customer's.
    const evidence = {
      post_id: snapshot.post_id,
      status: post.status,
      version: post.version,
      content_hash: contentHash,
    };
    const present =
      post.status === "publish" && contentHash === cmsContentHash(snapshot.title, snapshot.content);
    return present
      ? { kind: "present", evidence, external_action_id: snapshot.post_id, detail: post }
      : { kind: "not_seen", evidence, detail: post };
  },
};

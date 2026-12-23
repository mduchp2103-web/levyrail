import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import {
  UUID,
  isTime,
  length,
  type Obj,
  parseTime,
  zeroCostEstimate,
  SHOPIFY_PRODUCT_STATUS as PRODUCT_STATUS,
} from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type ShopifyContentObject,
  type ShopifyContentReadParams,
  type ShopifyContentReadRequest,
} from "./port.js";

// `shopify.publish_product` and `shopify.publish_article` (docs/debut/f1c-notion-shopify-content-
// spec.md, Draft): the agent publishes with its own Shopify token; Levyrail reads the object by its
// handle with the customer's read-only token. NOT in any registry until the founder's decisions
// D-c1 (the scopes `read_products` and `read_content`) to D-c3 and C1's port.

export const SHOPIFY_PUBLISH_PRODUCT_PAYLOAD_SCHEMA = "levyrail.shopify_publish_product.v1";
export const SHOPIFY_PUBLISH_ARTICLE_PAYLOAD_SCHEMA = "levyrail.shopify_publish_article.v1";

/** Closed list (F1c §1). The API answers each with `422 invalid_payload`. */
export const SHOPIFY_PUBLISH_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_shop",
  "invalid_blog",
  "invalid_handle",
  "invalid_title",
  "invalid_account",
] as const;
export type ShopifyPublishErrorCode = (typeof SHOPIFY_PUBLISH_ERROR_CODES)[number];

const fail = (code: ShopifyPublishErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

/** As `shopify.refund_order`: exactly `<name>.myshopify.com`. */
const SHOP = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;
/** Shopify's handle: lower case, digits and hyphens; as given, never folded (F1c §1). */
const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?$/;
const DIGITS = /^[1-9][0-9]{0,19}$/;
const MAX_TITLE = 255;
// One line: no control character at all (F1c §1).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const validTitle = (t: unknown): t is string =>
  typeof t === "string" && t !== "" && length(t) <= MAX_TITLE && !CONTROL.test(t);

type Kind = "product" | "article";
const SCHEMA: Record<Kind, string> = {
  product: SHOPIFY_PUBLISH_PRODUCT_PAYLOAD_SCHEMA,
  article: SHOPIFY_PUBLISH_ARTICLE_PAYLOAD_SCHEMA,
};

function prepareFor(kind: Kind, payload: Obj) {
  const fields =
    kind === "article" ? ["shop", "blog_id", "handle", "title"] : ["shop", "handle", "title"];
  for (const k of Object.keys(payload))
    if (![...fields, "account"].includes(k)) fail("unknown_field", `$.${k}`);
  for (const k of fields) if (payload[k] === undefined) fail("missing_field", `$.${k}`);
  const shop = payload.shop;
  if (typeof shop !== "string" || !SHOP.test(shop)) return fail("invalid_shop", "$.shop");
  if (kind === "article" && (typeof payload.blog_id !== "string" || !DIGITS.test(payload.blog_id)))
    fail("invalid_blog", "$.blog_id");
  if (typeof payload.handle !== "string" || !HANDLE.test(payload.handle))
    fail("invalid_handle", "$.handle");
  if (!validTitle(payload.title)) fail("invalid_title", "$.title");
  if (
    payload.account !== undefined &&
    (typeof payload.account !== "string" || !UUID.test(payload.account))
  )
    fail("invalid_account", "$.account");
  const out: Record<string, Json> = {};
  for (const k of [...fields, "account"]) {
    const v = payload[k];
    if (v !== undefined) out[k] = v;
  }
  return {
    payload_schema: SCHEMA[kind],
    payload: out,
    target: { host: shop, url: `https://${shop}/admin/api` },
  };
}

function planFor(
  kind: Kind,
  snapshot: Parameters<Adapter["verification_plan"]>[0],
): readonly PlannedCheck[] {
  if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
  if (snapshot.payload_schema !== SCHEMA[kind]) return [];
  const p: Obj = snapshot.payload;
  const blog = kind === "article" ? p.blog_id : null;
  if (typeof p.shop !== "string" || typeof p.handle !== "string" || !validTitle(p.title)) return [];
  if (kind === "article" && typeof blog !== "string") return [];
  const params: ShopifyContentReadParams = {
    provider: "shopify",
    shop: p.shop,
    kind,
    blog_id: typeof blog === "string" ? blog : null,
    handle: p.handle,
    title: p.title,
  };
  return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
}

function adapterFor(kind: Kind): Adapter {
  const adapter: Adapter = {
    types: [kind === "product" ? "shopify.publish_product" : "shopify.publish_article"],
    modes: ["delegated"],
    capabilities: { execute: false, observe: true, verify: true, report_cost: false },
    // ADR-032 §3.2, "found by key": the read finds the object by its handle (an article's within
    // its blog), so `object.id` is refused. The key is the payload's own, as `prepare` checked it
    // (digits and `[a-z0-9-]`, so never a `/` inside a part). It is unique per account and type
    // only, and is not the duplicate key: that is the evidence's `object_id` (ADR-032 §3.4).
    verify_only: {
      provider: "shopify",
      rule: {
        kind: "by_key",
        objectKeyOf: (p) =>
          typeof p.handle !== "string"
            ? null
            : kind === "article"
              ? typeof p.blog_id === "string"
                ? `${p.blog_id}/${p.handle}`
                : null
              : p.handle,
      },
    },
    prepare: (payload) => prepareFor(kind, payload),
    estimate: (_prepared, declared) => zeroCostEstimate(declared),
    verification_plan: (snapshot) => planFor(kind, snapshot),
    /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier. */
    async observe_result(ctx): Promise<ObserveResult> {
      const [planned] = adapter.verification_plan(ctx.snapshot);
      if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
      const port = ctx.ports[CONNECTOR_READ_PORT];
      if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
      const params = planned.params as unknown as ShopifyContentReadParams;
      const read = await (
        port as (req: ShopifyContentReadRequest) => Promise<ConnectorRead<ShopifyContentObject>>
      )({ provider: "shopify", operation: "content", params, action_id: ctx.action_id });
      const judged = judgeShopifyContent(params, read);
      if (judged.result === "pass")
        return {
          kind: "present",
          evidence: judged.evidence,
          ...(judged.evidence.object_id === null
            ? {}
            : { external_action_id: judged.evidence.object_id }),
        };
      const error = judged.evidence.error;
      if (judged.result === "unknown" && error !== null)
        return { kind: "inconclusive", code: error as string };
      return { kind: "not_seen", evidence: judged.evidence };
    },
  };
  return adapter;
}

export const shopifyPublishProductAdapter: Adapter = adapterFor("product");
export const shopifyPublishArticleAdapter: Adapter = adapterFor("article");

const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  o: ShopifyContentObject | null,
  extra: { failed?: string; error?: string } = {},
) => ({
  provider: "shopify",
  verdict,
  // The publication time never moves on an edit: one publication verifies one action (F1c §4.6).
  // Every pass and mismatch has it: the judge ends unpublished objects `unknown` before judging.
  object_id: o === null || o.published_at === null ? null : `${o.id}@${o.published_at}`,
  object_status:
    o === null ? null : (o.status ?? (o.published_at === null ? "hidden" : "published")),
  created_at: o?.published_at ?? null,
  // Never the title or the handle (customer content, F1c §4).
  failed: extra.failed ?? null,
  error: extra.error ?? null,
});

const second = (iso: unknown): number => Math.floor(parseTime(iso) / 1000);
const isKind = (k: unknown): boolean => k === "product" || k === "article";

const validPlan = (p: Partial<ShopifyContentReadParams> | null): p is ShopifyContentReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "shopify" &&
  typeof p.shop === "string" &&
  SHOP.test(p.shop) &&
  isKind(p.kind) &&
  (p.kind === "article"
    ? typeof p.blog_id === "string" && DIGITS.test(p.blog_id)
    : p.blog_id === null) &&
  typeof p.handle === "string" &&
  HANDLE.test(p.handle) &&
  validTitle(p.title);

const wellFormed = (o: ShopifyContentObject, kind: Kind): boolean =>
  typeof o.id === "string" &&
  DIGITS.test(o.id) &&
  typeof o.handle === "string" &&
  typeof o.title === "string" &&
  (o.published_at === null || isTime(o.published_at)) &&
  (kind === "product"
    ? typeof o.status === "string" && PRODUCT_STATUS.includes(o.status) && o.blog_id === null
    : o.status === null && typeof o.blog_id === "string" && DIGITS.test(o.blog_id));

/**
 * What a read by handle proves about THIS action (F1c §4, hard rule 6): one object with the
 * payload's handle (and blog), the approved title, live (`active` for a product) and **published
 * after the token, by the second**. `updated_at` is never part of the proof: an object live before
 * the token is `object_older_than_token` even with the right title. A null `published_at` is
 * `unknown` / `not_published`; the same second as the token is `unknown`, as F1 §4a.1.
 */
export function judgeShopifyContent(
  params: unknown,
  read: ConnectorRead<ShopifyContentObject>,
): ConnectorCheckRead {
  const p = params as Partial<ShopifyContentReadParams> | null;
  const unknown = (error: string, o: ShopifyContentObject | null = null): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  if (read.objects.length === 0) return unknown("item_not_found");
  const [o] = read.objects;
  // A handle is unique per shop and per blog: two objects can only be a broken answer.
  if (o === undefined || read.objects.length > 1 || !wellFormed(o, p.kind))
    return unknown("malformed");
  if (o.handle !== p.handle) return unknown("malformed");
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed }),
  });
  if (p.kind === "article" && o.blog_id !== p.blog_id) return mismatch("wrong_parent");
  // Not live (a draft, or never published): nothing to judge yet, and no stable key (F1c §4.5).
  if (o.published_at === null) return unknown("not_published", o);
  // The strongest verdict first: an object live before the token is not this action's write.
  const published = second(o.published_at);
  const token = second(read.context.token_issued_at);
  // An unreadable token time proves nothing about when the object was made (hard rule 6).
  if (!Number.isFinite(token)) return unknown("invalid_plan", o);
  if (!Number.isFinite(published)) return unknown("malformed", o);
  if (published < token) return mismatch("object_older_than_token");
  if (published === token) return unknown("same_second_as_token", o);
  if (o.title !== p.title) return mismatch("title");
  if (p.kind === "product" && o.status !== "active") return mismatch("status");
  return { result: "pass", evidence: evidence("pass", o) };
}

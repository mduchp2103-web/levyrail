import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isTime, type Obj, parseTime, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type ShopifyContentStateObject,
  type ShopifyContentStateReadParams,
  type ShopifyContentStateReadRequest,
} from "./port.js";

// `shopify.unpublish_product` and `shopify.unpublish_article` (ADR-020 §3.2): the reverses of
// `shopify.publish_product` and `shopify.publish_article`, proposed only as an undo (§3.1). The
// agent unpublishes with its own Shopify token (delegated, as the original); Levyrail reads the
// object back by id with the customer's read-only token. Not in any registry: a reverse type is
// accepted only through the undo route (§3.5), which fills the ids from the original's evidence,
// and the worker's read (`content_state`) is wired by its owner.

export const SHOPIFY_UNPUBLISH_PRODUCT_PAYLOAD_SCHEMA = "levyrail.shopify_unpublish_product.v1";
export const SHOPIFY_UNPUBLISH_ARTICLE_PAYLOAD_SCHEMA = "levyrail.shopify_unpublish_article.v1";

/** Closed list. The API answers each with `422 invalid_payload`. */
export const SHOPIFY_UNPUBLISH_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_shop",
  "invalid_blog",
  "invalid_product",
  "invalid_article",
  "invalid_account",
] as const;
export type ShopifyUnpublishErrorCode = (typeof SHOPIFY_UNPUBLISH_ERROR_CODES)[number];

const fail = (code: ShopifyUnpublishErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

/** As the forward types: exactly `<name>.myshopify.com`, and ids as digits. */
const SHOP = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;
const DIGITS = /^[1-9][0-9]{0,19}$/;

type Kind = "product" | "article";
const SCHEMA: Record<Kind, string> = {
  product: SHOPIFY_UNPUBLISH_PRODUCT_PAYLOAD_SCHEMA,
  article: SHOPIFY_UNPUBLISH_ARTICLE_PAYLOAD_SCHEMA,
};
const ID_FIELD: Record<Kind, "product_id" | "article_id"> = {
  product: "product_id",
  article: "article_id",
};

function prepareFor(kind: Kind, payload: Obj) {
  const idField = ID_FIELD[kind];
  const fields = kind === "article" ? ["shop", "blog_id", idField] : ["shop", idField];
  for (const k of Object.keys(payload))
    if (![...fields, "account"].includes(k)) fail("unknown_field", `$.${k}`);
  for (const k of fields) if (payload[k] === undefined) fail("missing_field", `$.${k}`);
  const shop = payload.shop;
  if (typeof shop !== "string" || !SHOP.test(shop)) return fail("invalid_shop", "$.shop");
  if (kind === "article" && (typeof payload.blog_id !== "string" || !DIGITS.test(payload.blog_id)))
    fail("invalid_blog", "$.blog_id");
  const id = payload[idField];
  if (typeof id !== "string" || !DIGITS.test(id))
    fail(kind === "product" ? "invalid_product" : "invalid_article", `$.${idField}`);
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
  const id = p[ID_FIELD[kind]];
  const blog = kind === "article" ? p.blog_id : null;
  if (typeof p.shop !== "string" || !SHOP.test(p.shop)) return [];
  if (typeof id !== "string" || !DIGITS.test(id)) return [];
  if (kind === "article" && (typeof blog !== "string" || !DIGITS.test(blog))) return [];
  const params: ShopifyContentStateReadParams = {
    provider: "shopify",
    shop: p.shop,
    kind,
    blog_id: typeof blog === "string" ? blog : null,
    id,
  };
  return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
}

function adapterFor(kind: Kind): Adapter {
  const adapter: Adapter = {
    types: [kind === "product" ? "shopify.unpublish_product" : "shopify.unpublish_article"],
    modes: ["delegated"],
    // A reverse type (ADR-020 §3.1, A1): only the undo path builds its payload, from the
    // original's evidence; `POST /v1/actions` refuses it through `registry.undoOnly`, before
    // `resolve`, as `undo_only_type`.
    undo_only: true,
    capabilities: { execute: false, observe: true, verify: true, report_cost: false },
    prepare: (payload) => prepareFor(kind, payload),
    estimate: (_prepared, declared) => zeroCostEstimate(declared),
    verification_plan: (snapshot) => planFor(kind, snapshot),
    /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier. */
    async observe_result(ctx): Promise<ObserveResult> {
      const [planned] = adapter.verification_plan(ctx.snapshot);
      if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
      const port = ctx.ports[CONNECTOR_READ_PORT];
      if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
      const params = planned.params as unknown as ShopifyContentStateReadParams;
      const read = await (
        port as (
          req: ShopifyContentStateReadRequest,
        ) => Promise<ConnectorRead<ShopifyContentStateObject>>
      )({ provider: "shopify", operation: "content_state", params, action_id: ctx.action_id });
      const judged = judgeShopifyUnpublished(params, read);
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

export const shopifyUnpublishProductAdapter: Adapter = adapterFor("product");
export const shopifyUnpublishArticleAdapter: Adapter = adapterFor("article");

const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  o: ShopifyContentStateObject | null,
  extra: { failed?: string; error?: string } = {},
) => ({
  provider: "shopify",
  verdict,
  // The change that unpublished it: the database keys an undo's evidence as `<object_id>#undo`
  // (ADR-020 §3.2, migration 0148), so it never takes its original's key.
  // Shopify gives times with the shop's offset: one instant has one spelling here, in UTC, so the
  // key and the receipt's time (`Z` only) never depend on the shop's zone.
  // With no unpublish event (a mismatch or `no_unpublish_event`), the bare id still names the
  // object read, as a pass or a mismatch must; it never equals a pass key, which always has `@`.
  object_id:
    o === null ? null : o.unpublished_at === null ? o.id : `${o.id}@${utc(o.unpublished_at)}`,
  object_status:
    o === null ? null : (o.status ?? (o.published_at === null ? "hidden" : "published")),
  last_edited_time: o === null || o.unpublished_at === null ? null : utc(o.unpublished_at),
  failed: extra.failed ?? null,
  error: extra.error ?? null,
});

const second = (iso: unknown): number => Math.floor(parseTime(iso) / 1000);
/** Only for a time `wellFormed` already checked. */
const utc = (iso: string): string => new Date(parseTime(iso)).toISOString();
/** A time whose UTC form is RFC 3339: a four-digit year, 0001 to 9999. */
const rfcTime = (iso: string): boolean =>
  isTime(iso) && /^(?!0000)\d{4}-/.test(new Date(parseTime(iso)).toISOString());
/** Shopify's product statuses; anything else is a broken answer (and the receipt's status pattern). */
const PRODUCT_STATUS: readonly string[] = ["active", "draft", "archived", "unlisted"];

const validPlan = (
  p: Partial<ShopifyContentStateReadParams> | null,
): p is ShopifyContentStateReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "shopify" &&
  typeof p.shop === "string" &&
  SHOP.test(p.shop) &&
  (p.kind === "product" || p.kind === "article") &&
  (p.kind === "article"
    ? typeof p.blog_id === "string" && DIGITS.test(p.blog_id)
    : p.blog_id === null) &&
  typeof p.id === "string" &&
  DIGITS.test(p.id);

/** The shape the port promises; anything else is a broken answer, judged `unknown`. */
const wellFormed = (o: ShopifyContentStateObject, kind: Kind): boolean =>
  typeof o.id === "string" &&
  DIGITS.test(o.id) &&
  (o.unpublished_at === null || rfcTime(o.unpublished_at)) &&
  (o.published_at === null || rfcTime(o.published_at)) &&
  (kind === "product"
    ? typeof o.status === "string" && PRODUCT_STATUS.includes(o.status) && o.blog_id === null
    : o.status === null && typeof o.blog_id === "string" && DIGITS.test(o.blog_id));

/**
 * What a read by id proves about THIS undo (ADR-020 §3.2, amendment A2, hard rule 6): it is the
 * payload's object (and blog), it is not published (`published_at` null; a product is also
 * `draft`), and Shopify recorded its `unpublished` event **after the undo's token, by the second**.
 * `updated_at` is not used: it moves on any change, so an object hidden by a person before the token
 * and touched later would pass. No such event is `unknown` / `no_unpublish_event` (missing
 * evidence); an event before the token is `object_older_than_token`; the token's own second is
 * `unknown` / `same_second_as_token`, as F1 §4a.1. The other verdict and reason codes are those of
 * the forward judges. No answer, no object or a broken answer is `unknown`, never a fail.
 */
export function judgeShopifyUnpublished(
  params: unknown,
  read: ConnectorRead<ShopifyContentStateObject>,
): ConnectorCheckRead {
  const p = params as Partial<ShopifyContentStateReadParams> | null;
  const unknown = (
    error: string,
    o: ShopifyContentStateObject | null = null,
  ): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  if (read.objects.length === 0) return unknown("item_not_found");
  const [o] = read.objects;
  // `null` included: a broken answer is `unknown`, never a thrown error
  if (o == null || read.objects.length > 1 || !wellFormed(o, p.kind)) return unknown("malformed");
  const token = second(read.context.token_issued_at);
  // An unreadable token time proves nothing about when the change was made (#1053, hard rule 6).
  if (!Number.isFinite(token)) return unknown("invalid_plan");
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed }),
  });
  if (o.id !== p.id) return mismatch("wrong_parent");
  if (p.kind === "article" && o.blog_id !== p.blog_id) return mismatch("wrong_parent");
  if (o.published_at !== null) return mismatch("status");
  if (p.kind === "product" && o.status !== "draft") return mismatch("status");
  if (o.unpublished_at === null) return unknown("no_unpublish_event", o);
  const unpublished = second(o.unpublished_at);
  if (unpublished < token) return mismatch("object_older_than_token");
  if (unpublished === token) return unknown("same_second_as_token", o);
  return { result: "pass", evidence: evidence("pass", o) };
}

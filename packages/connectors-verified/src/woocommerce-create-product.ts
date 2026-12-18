import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, length, type Obj, parseTime, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type WooProductObject,
  type WooProductReadParams,
  type WooProductReadRequest,
} from "./port.js";
import { WOO_POST_ID, correctedTime, isWooStore } from "./woocommerce.js";

export const WOOCOMMERCE_CREATE_PRODUCT_PAYLOAD_SCHEMA = "levyrail.woocommerce_create_product.v1";

/** Closed list (docs/connectors/woocommerce.md §1). The API answers each with `422 invalid_payload`. */
export const WOOCOMMERCE_CREATE_PRODUCT_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_store",
  "invalid_slug",
  "invalid_name",
  "invalid_status",
  "invalid_account",
] as const;
export type WooCommerceCreateProductErrorCode =
  (typeof WOOCOMMERCE_CREATE_PRODUCT_ERROR_CODES)[number];

const fail = (code: WooCommerceCreateProductErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/** Lower-case words joined by single hyphens: WordPress's own slug form, at most 200 characters. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STATUSES = ["publish", "draft"] as const;
/** Characters a store may rewrite in a title (`&` to `&amp;`, tags stripped): refused at prepare. */
const NORMALISED = /[&<>]/;
// One line (spec §1): no control character, and no Unicode line or paragraph separator.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * `woocommerce.create_product` (docs/connectors/woocommerce.md §1 to §4, ADR-011c): the agent creates
 * the product with its own WooCommerce key; Levyrail reads it back by the approved slug with the
 * customer's read-only key. The store that receives that key is the connected account's, never the
 * payload's. The description, price, images and categories are not in the payload and are not read.
 */
export const woocommerceCreateProductAdapter: Adapter = {
  types: ["woocommerce.create_product"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["store", "slug", "name", "status", "account"], "$");
    for (const k of ["store", "slug", "name", "status"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const store = payload.store;
    if (typeof store !== "string" || !isWooStore(store)) fail("invalid_store", "$.store");
    const slug = payload.slug;
    if (typeof slug !== "string" || slug.length > 200 || !SLUG.test(slug))
      fail("invalid_slug", "$.slug");
    const name = payload.name;
    if (typeof name !== "string" || name.trim() === "" || length(name) > 255 || CONTROL.test(name))
      fail("invalid_name", "$.name");
    // WordPress trims a title when it saves it, and encodes `&` and strips tags for a key without
    // `unfiltered_html` (spec §4, to check): a name it would store differently could never match, so
    // it is refused here rather than ending in a false mismatch.
    if (name !== name.trim() || NORMALISED.test(name)) fail("invalid_name", "$.name");
    const status = payload.status;
    if (typeof status !== "string" || !(STATUSES as readonly string[]).includes(status))
      fail("invalid_status", "$.status");
    const out: Record<string, Json> = {
      store: store as string,
      slug: slug as string,
      name: name as string,
      status: status as string,
    };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: WOOCOMMERCE_CREATE_PRODUCT_PAYLOAD_SCHEMA,
      payload: out,
      target: { host: store as string, url: `https://${store as string}/wp-json/wc/v3/products` },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== WOOCOMMERCE_CREATE_PRODUCT_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    // The store and the slug end up in a URL and in a key: re-check their form, as prepare did.
    if (typeof p.store !== "string" || !isWooStore(p.store)) return [];
    if (typeof p.slug !== "string" || p.slug.length > 200 || !SLUG.test(p.slug)) return [];
    if (typeof p.name !== "string" || typeof p.status !== "string") return [];
    const params: WooProductReadParams = {
      provider: "woocommerce",
      store: p.store,
      slug: p.slug,
      name: p.name,
      status: p.status,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `stripeRefundAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = woocommerceCreateProductAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as WooProductReadParams;
    const read = await (
      port as (req: WooProductReadRequest) => Promise<ConnectorRead<WooProductObject>>
    )({
      provider: "woocommerce",
      operation: "product_by_slug",
      params,
      action_id: ctx.action_id,
    });
    const judged = judgeWooProduct(params, read);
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

const validPlan = (p: Partial<WooProductReadParams> | null): p is WooProductReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "woocommerce" &&
  typeof p.store === "string" &&
  isWooStore(p.store) &&
  typeof p.slug === "string" &&
  p.slug.length <= 200 &&
  SLUG.test(p.slug) &&
  typeof p.name === "string" &&
  typeof p.status === "string" &&
  (STATUSES as readonly string[]).includes(p.status);

/**
 * What a read of the products with the approved slug proves about THIS action (docs/connectors/
 * woocommerce.md §4, hard rule 6), in the spec's order: exactly one product; of this slug and not a
 * variation; made after the token (the store's time, corrected by its `Date` header, in a window of
 * two seconds each side); the approved name and status. Anything that cannot be read is `unknown`,
 * never a pass or a fail. The creation date is writable by an administrator and by the agent's own
 * key, so a pass is not proof that the product was made for this action (limit (a)); which product
 * verifies at most one action per org is enforced where the evidence is stored (`object_id` is its
 * key, with no time in it), not here.
 */
export function judgeWooProduct(
  params: unknown,
  read: ConnectorRead<WooProductObject>,
): ConnectorCheckRead {
  const p = params as Partial<WooProductReadParams> | null;
  const evidence = (
    verdict: "pass" | "mismatch" | "unknown",
    o: WooProductObject | null,
    extra: { failed?: string; error?: string } = {},
  ) => {
    const plan = validPlan(p) ? p : null;
    const created =
      o !== null && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(o.created_gmt)
        ? `${o.created_gmt}Z`
        : null;
    return {
      provider: "woocommerce",
      verdict,
      // A product id of the wrong form is never part of a key (spec §4).
      object_id:
        o === null || plan === null || !WOO_POST_ID.test(o.id)
          ? null
          : `${plan.store}/product/${o.id}`,
      // The product's status, never its name or slug (spec §4, "the evidence").
      object_status: o !== null && /^[a-z]{1,20}$/.test(o.status) ? o.status : null,
      amount_minor: null,
      currency: null,
      created_at: created !== null && Number.isFinite(parseTime(created)) ? created : null,
      failed: extra.failed ?? null,
      matched_by: null,
      error: extra.error ?? null,
    };
  };
  const unknown = (error: string, o: WooProductObject | null = null): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const issuedMs = parseTime(read.context.token_issued_at);
  // An unreadable token time proves nothing about when a product was made (hard rule 6).
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan");

  // 1. found: exactly one. WordPress keeps no slug unique among drafts.
  if (read.objects.length === 0) return unknown("item_not_found");
  if (read.objects.length > 1) return unknown("ambiguous");
  const o = read.objects[0] as WooProductObject;
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed }),
  });
  // 2. belongs to the payload: a product of this slug, and not a variation; an id of this form.
  if (!WOO_POST_ID.test(o.id) || o.slug !== p.slug || o.type === "variation")
    return unknown("malformed", o);
  // A field of the wrong type or an empty type is a broken answer, not a mismatch (spec §4).
  if (typeof o.name !== "string" || typeof o.status !== "string") return unknown("malformed", o);
  if (typeof o.type !== "string" || o.type === "") return unknown("malformed", o);
  // 3. made after the token, as the store says
  const t = correctedTime(o.created_gmt, o.store_date, o.sent_at, o.fetched_at, issuedMs);
  if (t.kind === "unknown") return unknown(t.error, o);
  if (t.kind === "older") return mismatch("object_older_than_token");
  // 4. what was approved: the name as the store returns it, and the status
  if (o.name !== p.name) return mismatch("title");
  if (o.status !== p.status) return mismatch("status");
  return { result: "pass", evidence: evidence("pass", o) };
}

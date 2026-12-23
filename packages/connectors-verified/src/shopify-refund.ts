import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isObj, length, type Obj, zeroCostEstimate } from "./common.js";
import { isKnownCurrency, microsToMinor } from "./currency.js";
import { invalidPlan, judgeRefunds } from "./judge.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type ShopifyReadRequest,
  type ShopifyRefundObject,
  type ShopifyRefundReadParams,
} from "./port.js";

export const SHOPIFY_REFUND_PAYLOAD_SCHEMA = "levyrail.shopify_refund.v1";

/** Closed list (spec §2). The API answers each with `422 invalid_payload`. */
export const SHOPIFY_REFUND_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_shop",
  "invalid_order",
  "invalid_amount",
  "invalid_currency",
  "invalid_reason",
  "invalid_account",
] as const;
export type ShopifyRefundErrorCode = (typeof SHOPIFY_REFUND_ERROR_CODES)[number];

const fail = (code: ShopifyRefundErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/** Exactly `<name>.myshopify.com`: no scheme, port, path, upper case or look-alike host. */
const SHOP = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;
const ORDER_ID = /^[1-9][0-9]{0,19}$/;
/** Any Shopify REST id (an order's, a refund's): one spelling, no leading zero. */
const SHOPIFY_ID = ORDER_ID;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * `shopify.refund_order` (spec §2): the agent refunds with its own Shopify token; Levyrail reads the
 * order's refunds back with the customer's read-only token and stores the evidence. The host that
 * receives that token is the connected account's, never the payload's (spec §5): the payload's
 * `shop` must equal it, which C1's guarded function checks at propose and the read port checks
 * again. The refund amount is a typed payload field, never the cost estimate (spec §2a).
 */
export const shopifyRefundAdapter: Adapter = {
  types: ["shopify.refund_order"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  // ADR-032 §3.2, "id from the caller": the payload names the order, which can have many refunds;
  // the caller gives the refund's id, which the judge matches exactly (`matched_by: reported`). A
  // caller without that id cannot verify. Only Shopify's REST spelling (digits) is an id here; a
  // GraphQL `gid://shopify/Refund/<n>` is refused, not rewritten.
  verify_only: {
    provider: "shopify",
    rule: { kind: "from_caller", canonicalObjectId: (id) => (SHOPIFY_ID.test(id) ? id : null) },
  },
  prepare(payload) {
    onlyKeys(payload, ["shop", "order_id", "amount", "reason", "account"], "$");
    for (const k of ["shop", "order_id", "amount", "reason"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const shop = payload.shop;
    if (typeof shop !== "string" || !SHOP.test(shop)) fail("invalid_shop", "$.shop");
    const orderId = payload.order_id;
    if (typeof orderId !== "string" || !ORDER_ID.test(orderId)) fail("invalid_order", "$.order_id");
    const amount = payload.amount;
    if (!isObj(amount)) return fail("invalid_amount", "$.amount");
    onlyKeys(amount, ["amount_micros", "currency"], "$.amount");
    for (const k of ["amount_micros", "currency"])
      if (amount[k] === undefined) fail("missing_field", `$.amount.${k}`);
    if (!isKnownCurrency(amount.currency)) fail("invalid_currency", "$.amount.currency");
    if (microsToMinor(amount.amount_micros, amount.currency as string) === null)
      fail("invalid_amount", "$.amount.amount_micros");
    const reason = payload.reason;
    if (
      typeof reason !== "string" ||
      reason.trim() === "" ||
      length(reason) > 200 ||
      CONTROL.test(reason)
    )
      fail("invalid_reason", "$.reason");
    const out: Record<string, Json> = {
      shop: shop as string,
      order_id: orderId as string,
      amount: {
        amount_micros: amount.amount_micros as string,
        currency: amount.currency as string,
      },
      reason: reason as string,
    };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: SHOPIFY_REFUND_PAYLOAD_SCHEMA,
      payload: out,
      target: {
        host: shop as string,
        url: `https://${shop as string}/admin/api/orders/${orderId as string}/refunds`,
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== SHOPIFY_REFUND_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    const amount = p.amount;
    if (!isObj(amount) || typeof amount.currency !== "string") return [];
    const minor = microsToMinor(amount.amount_micros, amount.currency);
    if (minor === null || typeof p.shop !== "string" || typeof p.order_id !== "string") return [];
    const params: ShopifyRefundReadParams = {
      provider: "shopify",
      shop: p.shop,
      order: { id: p.order_id },
      amount_minor: minor,
      currency: amount.currency,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `stripeRefundAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = shopifyRefundAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as ShopifyRefundReadParams;
    const read = await (
      port as (req: ShopifyReadRequest) => Promise<ConnectorRead<ShopifyRefundObject>>
    )({ provider: "shopify", operation: "refunds_for_order", params, action_id: ctx.action_id });
    const judged = judgeShopifyRefund(params, read);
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

/** Judges a read of the order's refunds (spec §4a); the checks are shared with the other providers. */
export function judgeShopifyRefund(
  params: unknown,
  read: ConnectorRead<ShopifyRefundObject>,
): ConnectorCheckRead {
  const p = params as Partial<ShopifyRefundReadParams> | null;
  if (
    p === null || typeof p !== "object" || p.provider !== "shopify" ||
    p.order === undefined || typeof p.order.id !== "string" ||
    typeof p.amount_minor !== "string" || typeof p.currency !== "string"
  ) return invalidPlan("shopify"); // prettier-ignore
  return judgeRefunds(
    {
      provider: "shopify",
      parent: p.order.id,
      amount_minor: p.amount_minor,
      currency: p.currency,
      success: "success",
    },
    read.result === "ok"
      ? { ...read, objects: read.objects.map((o) => ({ ...o, parent: o.order_id })) }
      : read,
  );
}

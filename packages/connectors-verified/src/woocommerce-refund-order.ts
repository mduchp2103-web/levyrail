import type { Json } from "@levyrail/contracts";
import { parseMicrosStrict } from "@levyrail/money";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isObj, length, type Obj, parseTime, zeroCostEstimate } from "./common.js";
import { isKnownCurrency, microsToMinor } from "./currency.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type WooRefundObject,
  type WooRefundReadParams,
  type WooRefundReadRequest,
} from "./port.js";
import { WOO_ORDER_ID, WOO_REFUND_ID, correctedTime, isWooStore } from "./woocommerce.js";

export const WOOCOMMERCE_REFUND_ORDER_PAYLOAD_SCHEMA = "levyrail.woocommerce_refund_order.v1";

/** Closed list (docs/connectors/woocommerce.md §1). The API answers each with `422 invalid_payload`. */
export const WOOCOMMERCE_REFUND_ORDER_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_store",
  "invalid_order",
  "invalid_amount",
  "invalid_currency",
  "invalid_reason",
  "invalid_account",
] as const;
export type WooCommerceRefundOrderErrorCode = (typeof WOOCOMMERCE_REFUND_ORDER_ERROR_CODES)[number];

const fail = (code: WooCommerceRefundOrderErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

// One line (spec §1): no control character, and no Unicode line or paragraph separator.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * `woocommerce.refund_order` (docs/connectors/woocommerce.md §1 to §4, ADR-011c): the agent refunds
 * with its own WooCommerce key; Levyrail reads the order's refunds back with the customer's
 * read-only key. The store that receives that key is the connected account's, never the payload's:
 * the payload's `store` must equal it, which the guarded function checks at propose and the read
 * port checks again. The refund amount is a typed payload field, never the cost estimate.
 */
export const woocommerceRefundOrderAdapter: Adapter = {
  types: ["woocommerce.refund_order"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["store", "order_id", "amount", "reason", "account"], "$");
    for (const k of ["store", "order_id", "amount", "reason"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const store = payload.store;
    if (typeof store !== "string" || !isWooStore(store)) fail("invalid_store", "$.store");
    const orderId = payload.order_id;
    if (typeof orderId !== "string" || !WOO_ORDER_ID.test(orderId))
      fail("invalid_order", "$.order_id");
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
      store: store as string,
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
      payload_schema: WOOCOMMERCE_REFUND_ORDER_PAYLOAD_SCHEMA,
      payload: out,
      target: {
        host: store as string,
        url: `https://${store as string}/wp-json/wc/v3/orders/${orderId as string}/refunds`,
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== WOOCOMMERCE_REFUND_ORDER_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    const amount = p.amount;
    if (!isObj(amount) || typeof amount.currency !== "string") return [];
    if (microsToMinor(amount.amount_micros, amount.currency) === null) return [];
    // Both end up in a URL: re-check their form here, as prepare did.
    if (typeof p.store !== "string" || !isWooStore(p.store)) return [];
    if (typeof p.order_id !== "string" || !WOO_ORDER_ID.test(p.order_id)) return [];
    const params: WooRefundReadParams = {
      provider: "woocommerce",
      store: p.store,
      order: { id: p.order_id },
      amount_micros: amount.amount_micros as string,
      currency: amount.currency,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `stripeRefundAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = woocommerceRefundOrderAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as WooRefundReadParams;
    const read = await (
      port as (req: WooRefundReadRequest) => Promise<ConnectorRead<WooRefundObject>>
    )({
      provider: "woocommerce",
      operation: "refunds_for_order",
      params,
      action_id: ctx.action_id,
    });
    const judged = judgeWooRefund(params, read);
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

type Matched = "reported" | "search";

/** The id the evidence and its once-only key use: `<store>/refund/<id>` (spec §4). */
const objectId = (store: string, o: WooRefundObject): string => `${store}/refund/${o.id}`;

const createdAt = (o: WooRefundObject | null): string | null => {
  if (o === null) return null;
  const t = parseTime(`${o.created_gmt}Z`);
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(o.created_gmt) && Number.isFinite(t)
    ? `${o.created_gmt}Z`
    : null;
};

const validPlan = (p: Partial<WooRefundReadParams> | null): p is WooRefundReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "woocommerce" &&
  typeof p.store === "string" &&
  isWooStore(p.store) &&
  typeof p.order?.id === "string" &&
  WOO_ORDER_ID.test(p.order.id) &&
  typeof p.amount_micros === "string" &&
  typeof p.currency === "string" &&
  microsToMinor(p.amount_micros, p.currency) !== null;

type Verdict =
  | { readonly kind: "pass" }
  | { readonly kind: "mismatch"; readonly failed: string }
  | { readonly kind: "unknown"; readonly error: string };

/**
 * What a read of the order's refunds proves about THIS action (docs/connectors/woocommerce.md §3 and
 * §4, hard rule 6). The checks run in the spec's order and the first that fails decides: the refund
 * is of the payload's order and currency, was made after the token (by the store's time, corrected
 * with its `Date` header, in a window of two seconds on each side), has the approved amount in
 * micro-units (read at `dp=6`, parsed strictly, never rounded) and went to the payment gateway
 * (`refunded_payment`; a manual refund is a mismatch). Anything that cannot be read is `unknown`,
 * never a pass or a fail. Which refund verifies at most one action per org is enforced where the
 * evidence is stored (`object_id` is its key), not here.
 */
export function judgeWooRefund(
  params: unknown,
  read: ConnectorRead<WooRefundObject>,
): ConnectorCheckRead {
  const p = params as Partial<WooRefundReadParams> | null;
  const evidence = (
    verdict: "pass" | "mismatch" | "unknown",
    o: WooRefundObject | null,
    extra: { failed?: string; error?: string; matched_by?: Matched } = {},
  ) => {
    const plan = validPlan(p) ? p : null;
    return {
      provider: "woocommerce",
      verdict,
      // A refund id of the wrong form is never part of a key (spec §4).
      object_id:
        o === null || plan === null || !WOO_REFUND_ID.test(o.id) ? null : objectId(plan.store, o),
      object_status: o === null ? null : o.refunded_payment ? "gateway" : "manual",
      // The approved amount, which the approver already saw (spec §4); never a figure the store sent.
      amount_minor:
        o === null || plan === null ? null : microsToMinor(plan.amount_micros, plan.currency),
      currency: o === null || plan === null ? null : plan.currency,
      created_at: createdAt(o),
      failed: extra.failed ?? null,
      matched_by: extra.matched_by ?? null,
      error: extra.error ?? null,
    };
  };
  const unknown = (
    error: string,
    o: WooRefundObject | null = null,
    matched_by?: Matched,
  ): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, {
      error,
      ...(matched_by === undefined ? {} : { matched_by }),
    }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const issuedMs = parseTime(read.context.token_issued_at);
  // An unreadable token time proves nothing about when a refund was made (hard rule 6).
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan");
  const approved = BigInt(p.amount_micros);

  /** One refund against the checks of §4, in order. */
  const judge = (o: WooRefundObject): Verdict => {
    if (!WOO_REFUND_ID.test(o.id)) return { kind: "unknown", error: "malformed" };
    if (o.order_id !== p.order.id) return { kind: "mismatch", failed: "wrong_parent" };
    if (o.order_currency !== p.currency) return { kind: "mismatch", failed: "currency" };
    const t = correctedTime(o.created_gmt, o.store_date, o.sent_at, o.fetched_at, issuedMs);
    if (t.kind === "unknown") return { kind: "unknown", error: t.error };
    if (t.kind === "older") return { kind: "mismatch", failed: "object_older_than_token" };
    const amount = parseMicrosStrict(o.amount);
    if (amount === null) return { kind: "unknown", error: "malformed" };
    if (amount !== approved) return { kind: "mismatch", failed: "amount" };
    if (!o.refunded_payment) return { kind: "mismatch", failed: "status" };
    return { kind: "pass" };
  };
  const result = (v: Verdict, o: WooRefundObject, matched_by: Matched): ConnectorCheckRead =>
    v.kind === "pass"
      ? { result: "pass", evidence: evidence("pass", o, { matched_by }) }
      : v.kind === "mismatch"
        ? { result: "fail", evidence: evidence("mismatch", o, { failed: v.failed, matched_by }) }
        : unknown(v.error, o, matched_by);

  const reported = read.context.reported_object_id;
  if (reported !== null) {
    // The id came from the agent and is a path segment of the read: a form that is not a refund id
    // is never looked up (the port refuses to send it, and this answers the same).
    if (!WOO_REFUND_ID.test(reported)) return unknown("malformed");
    const o = read.objects.find((x) => x.id === reported);
    // The agent named a refund that is not among this order's: say so.
    if (o === undefined) return unknown("reported_not_in_payment");
    const v = judge(o);
    // The same amount a second time on this order, not provably older (by hand or by the gateway): the
    // read shows the money going back twice (ADR-032 §3.7). The agent's id does not settle it.
    const twice = read.objects.some((x) => {
      if (x.id === o.id || x.order_id !== o.order_id) return false;
      if (parseMicrosStrict(x.amount) !== approved) return false;
      const other = judge(x);
      return !(other.kind === "mismatch" && other.failed === "object_older_than_token");
    });
    return v.kind === "pass" && twice
      ? unknown("ambiguous", o, "reported")
      : result(v, o, "reported");
  }

  // Nothing was reported: only a single refund of this order made after the token, with the approved
  // amount, can be this one. A refund of another amount or an older one is not a candidate; it is not
  // a mismatch of this action either. The order's currency is the order's, not a refund's: it is
  // judged first, so a refund list of another currency is a mismatch, not "not found".
  // The list is read by the order's own path, so a refund of another order in it, or an id of the
  // wrong form, means the store's answer is broken: unknown, never "not found" and never a currency
  // mismatch built on an object that cannot be named in evidence.
  for (const o of read.objects) {
    if (o.order_id !== p.order.id || !WOO_REFUND_ID.test(o.id))
      return unknown("malformed", o, "search");
  }
  const mine = read.objects;
  const other = mine.find((o) => o.order_currency !== p.currency);
  if (other !== undefined) return result({ kind: "mismatch", failed: "currency" }, other, "search");
  const candidates: [WooRefundObject, Verdict][] = [];
  for (const o of mine) {
    const amount = parseMicrosStrict(o.amount);
    if (amount === null) return unknown("malformed", o, "search");
    if (amount !== approved) continue;
    const v = judge(o);
    if (v.kind === "mismatch" && v.failed === "object_older_than_token") continue;
    candidates.push([o, v]);
  }
  // Exactly one refund can be this one. A second that is not provably older (a manual one, a tie, a
  // stamp the store's clock makes doubtful) is as much "another refund of the same amount" as a
  // second gateway refund: the answer is not a pass.
  if (candidates.length > 1) return unknown("ambiguous");
  const [only] = candidates;
  return only === undefined ? unknown("item_not_found") : result(only[1], only[0], "search");
}

import type { Json } from "@levyrail/contracts";
import {
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
  ACTION_SNAPSHOT_SCHEMA,
} from "@levyrail/actions-core";
import { UUID, type Obj, isObj, zeroCostEstimate } from "./common.js";
import { isKnownCurrency, microsToMinor } from "./currency.js";
import { invalidPlan, judgeRefunds } from "./judge.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type StripeReadRequest,
  type StripeRefundReadParams,
} from "./port.js";

export const STRIPE_REFUND_PAYLOAD_SCHEMA = "levyrail.stripe_refund.v1";
export const STRIPE_HOST = "api.stripe.com";
export const STRIPE_REFUND_REASONS = ["duplicate", "fraudulent", "requested_by_customer"] as const;

/** Closed list (spec §2). The API answers each with `422 invalid_payload`. */
export const STRIPE_REFUND_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_payment",
  "invalid_amount",
  "invalid_currency",
  "invalid_reason",
  "invalid_account",
] as const;
export type StripeRefundErrorCode = (typeof STRIPE_REFUND_ERROR_CODES)[number];

const fail = (code: StripeRefundErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

const PAYMENT_INTENT = /^pi_[A-Za-z0-9]{1,64}$/;
const CHARGE = /^(ch|py)_[A-Za-z0-9]{1,64}$/;

/**
 * `stripe.refund` (spec §2): the agent refunds with its own Stripe key; Levyrail reads the refund
 * back with the customer's read-only key and stores the evidence. The refund amount is a typed
 * payload field and never the cost estimate (spec §2a).
 */
export const stripeRefundAdapter: Adapter = {
  types: ["stripe.refund"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["payment_intent", "charge", "amount", "reason", "account"], "$");
    for (const k of ["amount", "reason"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const hasPi = payload.payment_intent !== undefined;
    const hasCh = payload.charge !== undefined;
    if (hasPi === hasCh) fail("invalid_payment", "$");
    const out: Record<string, Json> = {};
    if (hasPi) {
      const v = payload.payment_intent;
      if (typeof v !== "string" || !PAYMENT_INTENT.test(v))
        fail("invalid_payment", "$.payment_intent");
      out.payment_intent = v as string;
    } else {
      const v = payload.charge;
      if (typeof v !== "string" || !CHARGE.test(v)) fail("invalid_payment", "$.charge");
      out.charge = v as string;
    }
    const amount = payload.amount;
    if (!isObj(amount)) return fail("invalid_amount", "$.amount");
    onlyKeys(amount, ["amount_micros", "currency"], "$.amount");
    for (const k of ["amount_micros", "currency"])
      if (amount[k] === undefined) fail("missing_field", `$.amount.${k}`);
    if (!isKnownCurrency(amount.currency)) fail("invalid_currency", "$.amount.currency");
    if (microsToMinor(amount.amount_micros, amount.currency as string) === null)
      fail("invalid_amount", "$.amount.amount_micros");
    out.amount = {
      amount_micros: amount.amount_micros as string,
      currency: amount.currency as string,
    };
    const reason = payload.reason;
    if (
      typeof reason !== "string" ||
      !(STRIPE_REFUND_REASONS as readonly string[]).includes(reason)
    )
      fail("invalid_reason", "$.reason");
    out.reason = reason as string;
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: STRIPE_REFUND_PAYLOAD_SCHEMA,
      payload: out,
      target: { host: STRIPE_HOST, url: `https://${STRIPE_HOST}/v1/refunds` },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== STRIPE_REFUND_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    const amount = p.amount;
    if (!isObj(amount) || typeof amount.currency !== "string") return [];
    const minor = microsToMinor(amount.amount_micros, amount.currency);
    if (minor === null) return [];
    const payment =
      typeof p.payment_intent === "string"
        ? { kind: "payment_intent", id: p.payment_intent }
        : typeof p.charge === "string"
          ? { kind: "charge", id: p.charge }
          : null;
    if (payment === null) return [];
    const params: StripeRefundReadParams = {
      provider: "stripe",
      payment: payment as StripeRefundReadParams["payment"],
      amount_minor: minor,
      currency: amount.currency,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /**
   * Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier. `present` only on a pass; a
   * contradiction, or nothing, is `not_seen` (it proves nothing); no answer is `inconclusive`.
   */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = stripeRefundAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as StripeRefundReadParams;
    const read = await (port as (req: StripeReadRequest) => Promise<ConnectorRead>)({
      provider: "stripe",
      operation: "refunds_for_payment",
      params,
      action_id: ctx.action_id,
    });
    const judged = judgeStripeRefund(params, read);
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

/** Judges a read of the payment's refunds (spec §4a); the checks are shared with the other providers. */
export function judgeStripeRefund(params: unknown, read: ConnectorRead): ConnectorCheckRead {
  const p = params as Partial<StripeRefundReadParams> | null;
  if (
    p === null || typeof p !== "object" || p.provider !== "stripe" ||
    p.payment === undefined || typeof p.payment.id !== "string" ||
    typeof p.amount_minor !== "string" || typeof p.currency !== "string"
    ) return invalidPlan("stripe"); // prettier-ignore
  const { kind, id } = p.payment;
  return judgeRefunds(
    {
      provider: "stripe",
      parent: id,
      amount_minor: p.amount_minor,
      currency: p.currency,
      success: "succeeded",
    },
    read.result === "ok"
      ? { ...read, objects: read.objects.map((o) => ({ ...o, parent: o[kind] })) }
      : read,
  );
}

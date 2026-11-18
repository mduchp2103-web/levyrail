import {
  type LevyrailEvent,
  PAYMENT_SETTLED,
  type PaymentSettledData,
  PaymentSettledEvent,
  signWebhook,
  uuidv7,
} from "@levyrail/contracts";
import type { X402Event } from "./event.js";
import type { Signer } from "./reporter.js";
import type { LevyrailTax } from "./tax.js";

type Outcome = ReturnType<LevyrailTax["outcome"]>;

/**
 * `com.levyrail.payment.settled` CloudEvent for a settled x402 payment, signed with
 * Standard Webhooks (the secret must be a `whsec_` secret). Retries resend the same id and
 * body, so the receiver drops duplicates by `webhook-id`.
 */
export function cloudEventDelivery(
  event: X402Event,
  outcome: Outcome,
  tax: LevyrailTax,
  secret: string,
  now: Date,
): { body: string; signer: Signer } {
  const option = outcome.option;
  if (option === undefined)
    throw new Error("cloudevents: settled option is not one of the tax options");
  const network = event.settlement.network;
  const data: PaymentSettledData = {
    protocol: { name: "x402", version: 2, scheme: event.requirements.scheme },
    payment: {
      amount: { value: event.settlement.amount, asset: option.asset_id, decimals: option.decimals },
      network,
      payer: event.payer === null ? null : `${network}:${event.payer}`,
      payee: `${network}:${event.requirements.pay_to}`,
      transaction_ref: {
        tx_hash: event.settlement.transaction,
        log_index: null,
        finality_state: "confirmed",
      },
    },
    quote_id: outcome.quote?.quote_id ?? null,
    option_index: outcome.optionIndex,
    tax_profile_applied: outcome.quote?.tax_profile_ref != null,
    quote_outcome: outcome.outcome,
    commercial_context: { resource: event.requirements.resource },
    evidence: event.evidence,
    evidence_refs: [],
  };
  const ce: LevyrailEvent<PaymentSettledData> = {
    specversion: "1.0",
    id: uuidv7(),
    type: PAYMENT_SETTLED,
    source: "urn:levyrail:x402-middleware",
    subject: `${network}:${event.settlement.transaction}`,
    time: event.settled_at,
    datacontenttype: "application/json",
    tenantid: tax.config.tenantId ?? "",
    recordedat: now.toISOString(),
    data,
  };
  const body = JSON.stringify(PaymentSettledEvent.parse(ce));
  const signer: Signer = (b, at) => ({
    body: b,
    headers: {
      "Content-Type": "application/cloudevents+json",
      ...signWebhook({
        id: ce.id,
        timestamp: Math.floor(at.getTime() / 1000),
        payload: b,
        secrets: [secret],
      }),
    },
  });
  return { body, signer };
}

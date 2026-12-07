// A fake Stripe for the verification tests (same idea as packages/wordpress-fake): an in-memory
// list of refunds and the `connector_read` port the worker will supply, built on it. It records
// every request it would make, so a test can prove that only reads happen.
import type { ConnectorRead, StripeReadRequest, StripeRefundObject } from "../../src/index.js";

export interface FakeRefund {
  id: string;
  payment_intent?: string;
  charge?: string;
  /** Stripe's minor unit, an integer (a string here: money is never a number). */
  amount: string;
  /** Stripe writes currencies in lower case. */
  currency: string;
  status: "succeeded" | "pending" | "failed" | "canceled";
  /** Unix seconds, as Stripe. */
  created: number;
}

export type FakeMode = "ok" | "unavailable" | "no_credential" | "truncated";

export function fakeStripe(refunds: FakeRefund[] = []) {
  const calls: { method: string; path: string }[] = [];
  const state = { mode: "ok" as FakeMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: StripeReadRequest): Promise<ConnectorRead> => {
      const q = req.params.payment;
      calls.push({ method: "GET", path: `/v1/refunds?${q.kind}=${q.id}` });
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      // The list of THIS payment's refunds, plus (like the real port) the refund the agent reported,
      // read by id (GET /v1/refunds/{id}), so a reported refund of another payment is seen as such.
      const reported = context.reported_object_id;
      const byId =
        reported === null
          ? undefined
          : refunds.find((r) => r.id === reported && r[q.kind] !== q.id);
      if (byId !== undefined) calls.push({ method: "GET", path: `/v1/refunds/${byId.id}` });
      const objects: StripeRefundObject[] = [
        ...refunds.filter((r) => r[q.kind] === q.id),
        ...(byId === undefined ? [] : [byId]),
      ].map((r) => ({
        id: r.id,
        payment_intent: r.payment_intent ?? null,
        charge: r.charge ?? null,
        amount_minor: r.amount,
        currency: r.currency.toUpperCase(),
        status: r.status,
        created_at: new Date(r.created * 1000).toISOString(),
      }));
      return Promise.resolve({
        result: "ok",
        context,
        objects,
        truncated: state.mode === "truncated",
      });
    };
  return { refunds, calls, state, port };
}

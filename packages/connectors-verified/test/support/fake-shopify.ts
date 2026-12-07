// A fake Shopify for the verification tests: the shop's refunds in memory, and the `connector_read`
// port the worker will supply, built on it. Like the real port it takes the host from the connected
// ACCOUNT, never from the payload, and sends nothing when the payload's shop is another one.
import type { ConnectorRead, ShopifyReadRequest, ShopifyRefundObject } from "../../src/index.js";

export interface FakeShopifyRefund {
  id: string;
  order_id: string;
  /** Sum of the refund's successful transactions, in the shop currency's minor unit. */
  amount: string;
  currency: string;
  status: "success" | "pending" | "failure" | "error";
  /** RFC 3339, as Shopify's `created_at`. */
  created_at: string;
}

export type FakeShopifyMode = "ok" | "unavailable" | "no_credential" | "truncated";

/** `accountHost` is the host of the customer's connected account (the `connector_accounts` row). */
export function fakeShopify(accountHost: string, refunds: FakeShopifyRefund[] = []) {
  const calls: { method: string; host: string; path: string }[] = [];
  const state = { mode: "ok" as FakeShopifyMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: ShopifyReadRequest): Promise<ConnectorRead<ShopifyRefundObject>> => {
      // The credential goes only to the account's host: a payload naming another shop gets nothing.
      if (req.params.shop !== accountHost)
        return Promise.resolve({ result: "unavailable", code: "account_mismatch" });
      calls.push({
        method: "GET",
        host: accountHost,
        path: `/admin/api/orders/${req.params.order.id}/refunds.json`,
      });
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const objects: ShopifyRefundObject[] = refunds
        .filter((r) => r.order_id === req.params.order.id)
        .map((r) => ({
          id: r.id,
          order_id: r.order_id,
          amount_minor: r.amount,
          currency: r.currency,
          status: r.status,
          created_at: r.created_at,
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

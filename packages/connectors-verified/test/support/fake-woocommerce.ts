// A fake WooCommerce store for the verification tests: its orders and refunds in memory, a clock of
// its own, and the `connector_read` port the worker will supply, built on it. Like the real port it
// takes the host from the connected ACCOUNT, never from the payload, sends nothing when the payload's
// store is another one, sends GET only, names its fields and pins `dp=6`; every request is recorded.
import type { ConnectorRead, WooRefundObject, WooRefundReadRequest } from "../../src/index.js";

export interface FakeWooRefund {
  id: string;
  order_id: string;
  /** What the store sends as `amount` at `dp=6`. */
  amount: string;
  refunded_payment: boolean;
  /** `date_created_gmt` as sent: `YYYY-MM-DDTHH:MM:SS`, no offset. */
  date_created_gmt: string;
  /** The local time, which a judge must never read. */
  date_created?: string;
}

export interface FakeWooCall {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
}

export type FakeWooMode = "ok" | "unavailable" | "no_credential" | "truncated";

/** `accountHost` is the host of the customer's connected account (the `connector_accounts` row). */
export function fakeWooCommerce(
  accountHost: string,
  orders: Record<string, string>,
  refunds: FakeWooRefund[] = [],
) {
  const calls: FakeWooCall[] = [];
  const state = {
    mode: "ok" as FakeWooMode,
    /** Levyrail's time when the request was sent, and when its answer arrived. */
    sent_at: "2026-12-05T10:00:30.000Z",
    fetched_at: "2026-12-05T10:00:30.000Z",
    /** The store's `Date` header; `undefined` is "the same second as sent_at", `null` is missing. */
    date_header: undefined as string | null | undefined,
  };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: WooRefundReadRequest): Promise<ConnectorRead<WooRefundObject>> => {
      // The key goes only to the account's host: a payload naming another store gets nothing.
      if (req.params.store !== accountHost)
        return Promise.resolve({ result: "unavailable", code: "account_mismatch" });
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      const order = req.params.order.id;
      calls.push({
        method: "GET",
        host: accountHost,
        path: `/wp-json/wc/v3/orders/${order}`,
        query: { _fields: "id,currency" },
      });
      const base = `/wp-json/wc/v3/orders/${order}/refunds`;
      calls.push(
        context.reported_object_id === null
          ? {
              method: "GET",
              host: accountHost,
              path: base,
              query: {
                per_page: "100",
                dp: "6",
                _fields: "id,amount,refunded_payment,date_created_gmt",
              },
            }
          : {
              method: "GET",
              host: accountHost,
              path: `${base}/${context.reported_object_id}`,
              query: { dp: "6", _fields: "id,amount,refunded_payment,date_created_gmt" },
            },
      );
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const currency = orders[order];
      const date =
        state.date_header === undefined ? new Date(state.sent_at).toUTCString() : state.date_header;
      const objects: WooRefundObject[] =
        currency === undefined
          ? []
          : refunds
              .filter(
                (r) =>
                  r.order_id === order &&
                  (context.reported_object_id === null || r.id === context.reported_object_id),
              )
              .map((r) => ({
                id: r.id,
                order_id: r.order_id,
                order_currency: currency,
                amount: r.amount,
                refunded_payment: r.refunded_payment,
                created_gmt: r.date_created_gmt,
                store_date: date,
                sent_at: state.sent_at,
                fetched_at: state.fetched_at,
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

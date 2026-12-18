// A fake WooCommerce store's products, and the `connector_read` port the worker will supply, built
// on it: like the real port it takes the host from the connected ACCOUNT, never from the payload,
// sends nothing when the payload's store is another one, sends GET only and names its fields; the
// store answers drafts too (`status=any`) and may hold two drafts of one slug. Every request is
// recorded.
import type { ConnectorRead, WooProductObject, WooProductReadRequest } from "../../src/index.js";

export interface FakeWooProduct {
  id: string;
  slug: string;
  name: string;
  status: string;
  type: string;
  /** `date_created_gmt` as sent: `YYYY-MM-DDTHH:MM:SS`, no offset. */
  date_created_gmt: string;
}

export interface FakeWooProductCall {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
}

export type FakeWooProductMode = "ok" | "unavailable" | "no_credential" | "truncated";

export function fakeWooProducts(accountHost: string, products: FakeWooProduct[] = []) {
  const calls: FakeWooProductCall[] = [];
  const state = {
    mode: "ok" as FakeWooProductMode,
    sent_at: "2026-12-05T10:00:30.000Z",
    fetched_at: "2026-12-05T10:00:30.000Z",
    /** The store's `Date` header; `undefined` is "the same second as sent_at", `null` is missing. */
    date_header: undefined as string | null | undefined,
  };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: WooProductReadRequest): Promise<ConnectorRead<WooProductObject>> => {
      if (req.params.store !== accountHost)
        return Promise.resolve({ result: "unavailable", code: "account_mismatch" });
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      calls.push({
        method: "GET",
        host: accountHost,
        path: "/wp-json/wc/v3/products",
        query: {
          slug: req.params.slug,
          status: "any",
          _fields: "id,slug,name,status,type,date_created_gmt",
        },
      });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const date =
        state.date_header === undefined ? new Date(state.sent_at).toUTCString() : state.date_header;
      const objects: WooProductObject[] = products
        .filter((x) => x.slug === req.params.slug)
        .map((x) => ({
          id: x.id,
          slug: x.slug,
          name: x.name,
          status: x.status,
          type: x.type,
          created_gmt: x.date_created_gmt,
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
  return { products, calls, state, port };
}

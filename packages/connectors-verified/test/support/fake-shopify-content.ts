// A fake Shopify for `shopify.publish_product` / `shopify.publish_article` (F1c): products and
// articles in memory and the port the worker will supply. It reads by handle in the connected
// shop only (GET only, recorded), and gives a scheduled `published_at` (later than `now`) as null.
import type {
  ConnectorRead,
  ShopifyContentObject,
  ShopifyContentReadRequest,
} from "../../src/index.js";

export interface FakeContent extends ShopifyContentObject {
  readonly shop: string;
  readonly kind: "product" | "article";
}

export type FakeMode = "ok" | "unavailable" | "truncated" | "twice";

export function fakeShopifyContent(items: FakeContent[], account: { shop: string; now: string }) {
  const calls: { method: string; host: string; path: string }[] = [];
  const state = { mode: "ok" as FakeMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: ShopifyContentReadRequest): Promise<ConnectorRead<ShopifyContentObject>> => {
      const p = req.params;
      // Another shop than the account's: nothing is sent (F1 §5).
      if (p.shop !== account.shop)
        return Promise.resolve({ result: "unavailable", code: "account_mismatch" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const path =
        p.kind === "product"
          ? `/admin/api/2025-10/products.json?handle=${p.handle}`
          : `/admin/api/2025-10/blogs/${p.blog_id ?? ""}/articles.json?handle=${p.handle}`;
      calls.push({ method: "GET", host: p.shop, path });
      const found = items
        .filter(
          (i) =>
            i.shop === p.shop &&
            i.kind === p.kind &&
            i.handle === p.handle &&
            (p.kind === "product" || i.blog_id === p.blog_id),
        )
        .map((i): ShopifyContentObject => ({
          id: i.id,
          handle: i.handle,
          title: i.title,
          status: i.status,
          blog_id: i.blog_id,
          published_at:
            i.published_at !== null && Date.parse(i.published_at) > Date.parse(account.now)
              ? null
              : i.published_at,
        }));
      return Promise.resolve({
        result: "ok",
        context,
        objects: state.mode === "twice" ? [...found, ...found] : found,
        truncated: state.mode === "truncated",
      });
    };
  return { items, calls, state, port };
}

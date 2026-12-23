// ADR-032 §3.2 and the maintainer's decision A (levyrail-ops #4, 8004992070): Shopify's verify-only
// declarations. Publishing is "found by key" (the handle, an article's within its blog); a refund
// is "id from the caller" (the payload names the order, not the refund). Unpublishing is a reverse
// type and stays unverifiable.
import { type Adapter, createRegistry } from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import * as pkg from "../src/index.js";
import {
  shopifyPublishArticleAdapter,
  shopifyPublishProductAdapter,
  shopifyRefundAdapter,
} from "../src/index.js";

const ALL = Object.entries(pkg)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);
const SHOP_A = "alpha.myshopify.com";
const SHOP_B = "beta.myshopify.com";

describe("Shopify verify-only declarations", () => {
  const registry = createRegistry(ALL);

  it("publish_product: found by the prepared payload's handle, the provider is shopify", () => {
    const v = registry.verifiable("shopify.publish_product");
    expect(v?.adapter).toBe(shopifyPublishProductAdapter);
    expect(v?.provider).toBe("shopify");
    if (v?.rule.kind !== "by_key") throw new Error("expected by_key");
    for (const [shop, handle] of [
      [SHOP_A, "blue-mug"],
      [SHOP_B, "red-mug"],
    ] as const) {
      const prepared = shopifyPublishProductAdapter.prepare({ shop, handle, title: "Mug" });
      expect(v.rule.objectKeyOf(prepared.payload)).toBe(handle);
    }
    expect(v.rule.objectKeyOf({ shop: SHOP_A })).toBeNull();
  });

  it("publish_article: the key is the blog and the handle, so one handle in two blogs is two keys", () => {
    const v = registry.verifiable("shopify.publish_article");
    expect(v?.adapter).toBe(shopifyPublishArticleAdapter);
    if (v?.rule.kind !== "by_key") throw new Error("expected by_key");
    const keys = ["111", "222"].map((blog) =>
      v.rule.kind === "by_key"
        ? v.rule.objectKeyOf(
            shopifyPublishArticleAdapter.prepare({
              shop: SHOP_A,
              blog_id: blog,
              handle: "launch",
              title: "Launch",
            }).payload,
          )
        : null,
    );
    expect(keys).toEqual(["111/launch", "222/launch"]);
    expect(v.rule.objectKeyOf({ shop: SHOP_A, handle: "launch" })).toBeNull();
  });

  it("refund_order: the caller gives the refund's id, a Shopify id of digits; nothing else is one", () => {
    const v = registry.verifiable("shopify.refund_order");
    expect(v?.adapter).toBe(shopifyRefundAdapter);
    expect(v?.provider).toBe("shopify");
    if (v?.rule.kind !== "from_caller") throw new Error("expected from_caller");
    const canonical = v.rule.canonicalObjectId;
    if (canonical === undefined) throw new Error("expected canonicalObjectId");
    expect(canonical("1234567890")).toBe("1234567890");
    expect(canonical("9".repeat(20))).toBe("9".repeat(20));
    for (const bad of ["", "0", "01", "12a", " 12", "gid://shopify/Refund/12", "1".repeat(21)])
      expect([bad, canonical(bad)]).toEqual([bad, null]);
  });

  it("unpublishing is a reverse type and is not verifiable", () => {
    for (const t of ["shopify.unpublish_product", "shopify.unpublish_article"]) {
      expect(registry.undoOnly(t)).toBe(true);
      expect([t, registry.verifiable(t)]).toEqual([t, null]);
    }
  });
});

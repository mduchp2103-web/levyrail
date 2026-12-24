// ADR-032 §3.2, maintainer decision A: attack cases for the Shopify verify-only declarations (C10,
// independent tester). A publish is found by a key built from the prepared payload, so two
// different pages must never share a key and a key must never carry more than the page's name; a
// refund id comes from the caller, so only Shopify's own digits may pass as one.
import { type Adapter, createRegistry } from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import * as pkg from "../src/index.js";
import { shopifyPublishArticleAdapter, shopifyPublishProductAdapter } from "../src/index.js";

const ALL = Object.entries(pkg)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);
const registry = createRegistry(ALL);
const SHOP = "alpha.myshopify.com";

/** A seeded generator, so a failure repeats. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function keyRule(type: string) {
  const v = registry.verifiable(type);
  if (v?.rule.kind !== "by_key") throw new Error(`${type}: expected by_key`);
  return v.rule;
}
const prepares = (a: Adapter, p: Record<string, unknown>) => {
  try {
    return a.prepare(p as never).payload;
  } catch {
    return null;
  }
};

describe("shopify publish: the key is the page's name and nothing else", () => {
  const product = keyRule("shopify.publish_product");
  const article = keyRule("shopify.publish_article");

  it("a handle that is not a handle never reaches a key: prepare refuses it first", () => {
    const bad = [
      "",
      "-a",
      "a-",
      "A",
      "Blue-Mug",
      "a/b",
      "a b",
      "a\n",
      "\na",
      "a\u0000",
      "../x",
      "a..b",
      "caf\u00e9",
      "\uff41bc",
      "a_b",
      "a.b",
      "a%2fb",
      "a".repeat(256),
      "-",
    ];
    for (const handle of bad) {
      expect(
        prepares(shopifyPublishProductAdapter, { shop: SHOP, handle, title: "T" }),
        JSON.stringify(handle),
      ).toBeNull();
      expect(
        prepares(shopifyPublishArticleAdapter, { shop: SHOP, blog_id: "1", handle, title: "T" }),
        JSON.stringify(handle),
      ).toBeNull();
    }
    for (const handle of ["a", "0", "a-b", "a".repeat(255), "9-9"])
      expect(
        prepares(shopifyPublishProductAdapter, { shop: SHOP, handle, title: "T" }),
        handle,
      ).not.toBeNull();
  });

  it("a blog id that is not digits never reaches a key", () => {
    for (const blog_id of ["", "1/2", "1 ", " 1", "a", "1\n", "\uff11", "-1", "1.0", "1e3", "0x1"])
      expect(
        prepares(shopifyPublishArticleAdapter, { shop: SHOP, blog_id, handle: "h", title: "T" }),
        JSON.stringify(blog_id),
      ).toBeNull();
  });

  it("two different pages never share a key; one page always has the same key", () => {
    const rnd = rng(4242);
    const chars = "abc019-";
    const word = () => {
      const n = 1 + Math.floor(rnd() * 5);
      const w = Array.from({ length: n }, () => chars[Math.floor(rnd() * chars.length)]).join("");
      return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(w) ? w : "x";
    };
    const digits = () => String(1 + Math.floor(rnd() * 999));
    const seen = new Map<string, string>();
    for (let i = 0; i < 3000; i++) {
      const blog = digits();
      const handle = word();
      const page = `${blog}|${handle}`;
      const payload = prepares(shopifyPublishArticleAdapter, {
        shop: SHOP,
        blog_id: blog,
        handle,
        title: "T",
      });
      const k = article.objectKeyOf(payload ?? {});
      expect(k, page).not.toBeNull();
      expect(article.objectKeyOf(payload ?? {}), page).toBe(k);
      const prior = seen.get(k ?? "");
      expect(prior === undefined || prior === page, `${k ?? ""} ← ${prior ?? ""} and ${page}`).toBe(
        true,
      );
      seen.set(k ?? "", page);
      // a product's key is its handle; the same handle in an article is another key
      const pk = product.objectKeyOf(
        prepares(shopifyPublishProductAdapter, { shop: SHOP, handle, title: "T" }) ?? {},
      );
      expect(pk).toBe(handle);
      expect(pk).not.toBe(k);
    }
  });

  it("the key of a payload that does not name the page is null, whatever else it holds", () => {
    for (const p of [
      {},
      { handle: 7 },
      { handle: null },
      { handle: ["a"] },
      { handle: { toString: "a" } },
      { blog_id: "1" },
    ]) {
      expect(product.objectKeyOf(p as never), JSON.stringify(p)).toBeNull();
      expect(article.objectKeyOf(p as never), JSON.stringify(p)).toBeNull();
    }
    // an article needs both parts; a number for the blog is not the blog
    expect(article.objectKeyOf({ handle: "h", blog_id: 5 })).toBeNull();
    expect(article.objectKeyOf({ handle: "h" })).toBeNull();
  });
});

describe("shopify refund: the refund id comes from the caller, in Shopify's own spelling", () => {
  const v = registry.verifiable("shopify.refund_order");
  if (v?.rule.kind !== "from_caller" || v.rule.canonicalObjectId === undefined)
    throw new Error("expected from_caller with a canonical spelling");
  const canonical = v.rule.canonicalObjectId;

  it("takes 1 to 20 digits that do not start with 0, as they are written", () => {
    for (const ok of ["1", "9", "10", "1234567890", "9".repeat(20), "1".repeat(19)])
      expect(canonical(ok), ok).toBe(ok);
  });

  it("refuses everything else, never rewriting it into an id", () => {
    const bad = [
      "",
      "0",
      "00",
      "01",
      "1".repeat(21),
      "9".repeat(25),
      "+1",
      "-1",
      "1.0",
      "1e5",
      "0x1f",
      " 1",
      "1 ",
      "1\n",
      "\n1",
      "1\u0000",
      "\uff11\uff12",
      "\u0661\u0662",
      "gid://shopify/Refund/12",
      "gid://shopify/Order/12",
      "12/13",
      "12,13",
      "12a",
      "a12",
      "__proto__",
      "NaN",
      "Infinity",
    ];
    for (const b of bad)
      expect([JSON.stringify(b), canonical(b)]).toEqual([JSON.stringify(b), null]);
  });

  it("is not the declaration of a reverse type, an unpublish or an unknown type", () => {
    for (const t of [
      "shopify.unpublish_product",
      "shopify.unpublish_article",
      "shopify.refund_order ",
      "SHOPIFY.refund_order",
      "shopify.__proto__",
      "shopify",
    ])
      expect([t, registry.verifiable(t)]).toEqual([t, null]);
    for (const t of ["shopify.publish_product", "shopify.publish_article", "shopify.refund_order"])
      expect(registry.verifiable(t)?.provider, t).toBe("shopify");
  });
});

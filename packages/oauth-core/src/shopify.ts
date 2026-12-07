import { createHmac, timingSafeEqual } from "node:crypto";

const SHOP = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;
/** A shop host exactly as ADR-011 §2.5 allows it; checked before any redirect. */
export const isShopifyShop = (v: unknown): v is string => typeof v === "string" && SHOP.test(v);

/**
 * Shopify's callback signature: HMAC-SHA256, hex, with the client secret, over the query's other
 * parameters sorted by name and joined as `name=value&…` (values as received, decoded).
 * A repeated parameter, a missing or malformed `hmac`: false.
 */
export function verifyShopifyHmac(query: URLSearchParams, clientSecret: string): boolean {
  const given = query.getAll("hmac");
  if (given.length !== 1 || !/^[0-9a-f]{64}$/.test(given[0] ?? "")) return false;
  const names = [...new Set(query.keys())].filter((k) => k !== "hmac").sort();
  const pairs: string[] = [];
  for (const k of names) {
    const values = query.getAll(k);
    if (values.length !== 1) return false;
    pairs.push(`${k}=${values[0] ?? ""}`);
  }
  const want = createHmac("sha256", clientSecret).update(pairs.join("&"), "utf8").digest();
  return timingSafeEqual(want, Buffer.from(given[0] ?? "", "hex"));
}

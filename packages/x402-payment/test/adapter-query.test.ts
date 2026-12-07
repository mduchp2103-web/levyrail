import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AdapterPayloadError } from "@levyrail/actions-core";
import type { Json } from "@levyrail/contracts";
import { x402PaymentAdapter } from "../src/index.js";

// ADR-009 §2.3a (founder, 7/12/2026): the resource is stored and matched by origin and path; a
// query string is kept only as its SHA-256, never as text.

const payload = (resource: Json): Record<string, Json> => ({
  wallet: "0x1111111111111111111111111111111111111111",
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  pay_to: "0x2222222222222222222222222222222222222222",
  amount: "1250000",
  resource,
});
const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const codeOf = (resource: Json): string => {
  try {
    x402PaymentAdapter.prepare(payload(resource));
    return "ok";
  } catch (e) {
    if (e instanceof AdapterPayloadError) return e.code;
    throw e;
  }
};

describe("x402.payment: the query string of the resource", () => {
  it("stores origin and path, and the query only as its hash", () => {
    const query = "month=2026-11&token=SECRET-abc%20def";
    const p = x402PaymentAdapter.prepare(payload(`HTTPS://API.Example.com/v1/report?${query}`));
    expect(p.payload.resource).toBe("https://api.example.com/v1/report");
    expect(p.payload.resource_query_sha256).toBe(sha(query));
    expect(p.target).toEqual({ host: "api.example.com", url: "https://api.example.com/v1/report" });
    // Nothing the adapter returns holds the query's text.
    const all = JSON.stringify(p);
    expect(all).not.toContain("SECRET");
    expect(all).not.toContain("2026-11");
    expect(all).not.toContain("?");
  });

  it("without a query there is no key, not null", () => {
    const p = x402PaymentAdapter.prepare(payload("https://api.example.com/v1/report"));
    expect("resource_query_sha256" in p.payload).toBe(false);
  });

  it("the hash is of the characters as sent: another query, order or case is another payload", () => {
    const of = (q: string): Json | undefined =>
      x402PaymentAdapter.prepare(payload(`https://api.example.com/x?${q}`)).payload
        .resource_query_sha256;
    expect(of("a=1&b=2")).toBe(sha("a=1&b=2"));
    expect(of("a=1&b=2")).toBe(of("a=1&b=2"));
    expect(of("b=2&a=1")).toBe(sha("b=2&a=1"));
    expect(of("A=1&b=2")).not.toBe(of("a=1&b=2"));
    expect(of("a=%41")).toBe(sha("a=%41"));
    // A second "?" belongs to the query.
    expect(of("a=1?b=2")).toBe(sha("a=1?b=2"));
    // A query on the root path.
    const root = x402PaymentAdapter.prepare(payload("https://api.example.com?a=1"));
    expect(root.payload.resource).toBe("https://api.example.com/");
    expect(root.payload.resource_query_sha256).toBe(sha("a=1"));
  });

  it("refuses what would have to be repaired, with invalid_resource", () => {
    for (const bad of [
      "https://api.example.com/x?", // a bare "?": the parser would drop it
      "https://api.example.com/x?a=1#f", // fragment
      "https://api.example.com/x?a=1 2", // space
      "https://api.example.com/x?a=1\\2", // backslash
      "https://api.example.com/x?a=\u0007", // control
      "https://user:pw@api.example.com/x?a=1", // userinfo
      "http://api.example.com/x?a=1", // not https
      "https://api.example.com/x?" + "a".repeat(2048), // the whole URL is over 2 048
    ])
      expect(codeOf(bad), bad).toBe("invalid_resource");
    expect(codeOf("https://api.example.com/x?" + "a".repeat(2000))).toBe("ok");
  });
});

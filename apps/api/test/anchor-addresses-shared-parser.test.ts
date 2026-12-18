// #1651 step 2: the API's list parser is the contract's `parseAnchorAddressList` (the worker's too),
// so a refusal here is the same word the contract gives, and an accepted list is the contract's list
// with the issuer added. If the API grows its own parsing again, a case below goes red. Two-tenant
// data: N/A (an environment variable, no tenant data).
import { parseAnchorAddressList } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { parseAnchorAddresses } from "../src/anchor-addresses.js";

const ISSUER = "https://api.levyrail.example";
const BASE = "0x" + "ab".repeat(20);
const entry = (o: Record<string, unknown> = {}) => ({
  chain: "eip155:8453",
  address: BASE,
  from: "2026-12-01T00:00:00Z",
  until: null,
  ...o,
});
const cases: readonly (readonly [string, string, string | undefined])[] = [
  ["not json", "{oops", "production"],
  ["not an array", "{}", "production"],
  ["too long", JSON.stringify([entry()]) + " ".repeat(32_768), "production"],
  ["an entry the contract refuses", JSON.stringify([entry({ address: "nope" })]), "production"],
  [
    "a test network in production",
    JSON.stringify([entry({ chain: "eip155:84532" })]),
    "production",
  ],
  ["a mainnet in staging", JSON.stringify([entry()]), "staging"],
  ["an unknown environment", JSON.stringify([entry()]), "prod"],
  ["no environment", JSON.stringify([entry()]), undefined],
  [
    "two open entries on one chain",
    JSON.stringify([entry(), entry({ from: "2026-12-02T00:00:00Z" })]),
    "production",
  ],
  ["a good list", JSON.stringify([entry()]), "production"],
];

describe("the API parses LEVYRAIL_ANCHOR_ADDRESSES with the contract's function", () => {
  it.each(cases)("%s", (_name, raw, env) => {
    const shared = parseAnchorAddressList(raw, env);
    const api = parseAnchorAddresses(raw, ISSUER, env);
    if (shared.ok) {
      expect(api).toEqual({ ok: true, body: { issuer: ISSUER, addresses: shared.addresses } });
    } else {
      expect(api).toEqual({ ok: false, reason: shared.reason });
    }
  });

  it("covers both an accepted list and a refusal", () => {
    const outcomes = cases.map(([, raw, env]) => parseAnchorAddressList(raw, env).ok);
    expect(outcomes).toContain(true);
    expect(outcomes).toContain(false);
  });
});

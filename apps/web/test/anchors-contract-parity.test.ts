import { ANCHOR_CHAINS, PublicAnchorPeriod, PublicAnchorsResponse } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { CHAIN_NAMES } from "../src/anchor-lines.js";
import { publicAnchors, readDay } from "../src/public-anchors.js";

/**
 * The /anchors page reads `GET /public/anchors` with a hand reader (no zod in the web bundle).
 * Held equal to C3's contract (#2044, `PublicAnchorPeriod`, `PublicAnchorsResponse`): every case
 * below is read by both, and both must accept it or both refuse it.
 */
const HEX = "ab".repeat(32);
const TX = `0x${"cd".repeat(32)}`;
const SOL_TX = "5".repeat(88);
const anchored = (chain = "eip155:8453") => ({
  chain,
  status: "anchored",
  tx: chain.startsWith("solana:") ? SOL_TX : TX,
  block: "123",
  block_time: "2026-12-17T00:20:11.000Z",
});
const pending = (chain = "eip155:8453") => ({
  chain,
  status: "pending",
  tx: null,
  block: null,
  block_time: null,
});
const stamped = {
  status: "stamped",
  gen_time: "2026-12-17T00:16:00.000Z",
  tsa: "CN=Example TSA 01, O=Example, C=EU",
  token_sha256: HEX,
};
const base = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
  period: "2026-12-16",
  tree_size: 64,
  root: HEX,
  chains: [anchored()],
  ...more,
});
const without = (o: Record<string, unknown>, key: string) => {
  const copy = { ...o };
  Reflect.deleteProperty(copy, key);
  return copy;
};

const DAYS: [string, unknown][] = [
  ["anchored, no timestamp", base()],
  ["pending chain", base({ chains: [pending()] })],
  ["unknown chain state", base({ chains: [{ ...pending(), status: "unknown" }] })],
  ["stamped", base({ timestamp: stamped })],
  [
    "timestamp pending",
    base({ timestamp: { status: "pending", gen_time: null, tsa: null, token_sha256: null } }),
  ],
  [
    "timestamp failed",
    base({ timestamp: { status: "failed", gen_time: null, tsa: null, token_sha256: null } }),
  ],
  [
    "two mainnets, sorted",
    base({ chains: [anchored(), anchored("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")] }),
  ],
  [
    "two mainnets, unsorted",
    base({ chains: [anchored("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), anchored()] }),
  ],
  ["one chain twice", base({ chains: [anchored(), anchored()] })],
  ["a mainnet and a test network", base({ chains: [anchored(), pending("eip155:84532")] })],
  ["test network only", base({ chains: [pending("eip155:84532")] })],
  ["an unknown chain", base({ chains: [pending("eip155:1")] })],
  ["no chain", base({ chains: [] })],
  ["chains not a list", base({ chains: anchored() })],
  ["tree 8", base({ tree_size: 8 })],
  ["tree 16", base({ tree_size: 16 })],
  ["tree 48", base({ tree_size: 48 })],
  ["tree 2^20", base({ tree_size: 2 ** 20 })],
  ["tree 2^21", base({ tree_size: 2 ** 21 })],
  ["tree as a string", base({ tree_size: "64" })],
  ["root in capitals", base({ root: HEX.toUpperCase() })],
  ["root too short", base({ root: HEX.slice(2) })],
  ["31 February", base({ period: "2026-02-31" })],
  ["29 February of a leap year", base({ period: "2028-02-29" })],
  ["month 13", base({ period: "2026-13-01" })],
  ["a time, not a day", base({ period: "2026-12-16T00:00:00Z" })],
  ["one more key", base({ leaf: HEX })],
  ["no root", without(base(), "root")],
  ["no period", without(base(), "period")],
  ["chain with one more key", base({ chains: [{ ...anchored(), note: "x" }] })],
  ["chain without block_time key", base({ chains: [without(pending(), "block_time")] })],
  ["anchored without tx", base({ chains: [{ ...anchored(), tx: null }] })],
  ["pending with a tx", base({ chains: [{ ...pending(), tx: TX }] })],
  ["tx too short", base({ chains: [{ ...anchored(), tx: "0x12" }] })],
  ["a Solana signature on Base", base({ chains: [{ ...anchored(), tx: SOL_TX }] })],
  ["block with a leading zero", base({ chains: [{ ...anchored(), block: "0123" }] })],
  ["block as a number", base({ chains: [{ ...anchored(), block: 123 }] })],
  [
    "block time without milliseconds",
    base({ chains: [{ ...anchored(), block_time: "2026-12-17T00:20:11Z" }] }),
  ],
  [
    "block time with an offset",
    base({ chains: [{ ...anchored(), block_time: "2026-12-17T01:20:11.000+01:00" }] }),
  ],
  ["stamped without tsa", base({ timestamp: { ...stamped, tsa: null } })],
  [
    "pending with a gen_time",
    base({
      timestamp: { status: "pending", gen_time: stamped.gen_time, tsa: null, token_sha256: null },
    }),
  ],
  ["tsa with a non-ASCII letter", base({ timestamp: { ...stamped, tsa: "CN=Zoë" } })],
  ["tsa of 257 characters", base({ timestamp: { ...stamped, tsa: "x".repeat(257) } })],
  ["tsa empty", base({ timestamp: { ...stamped, tsa: "" } })],
  ["timestamp with one more key", base({ timestamp: { ...stamped, url: "x" } })],
  ["timestamp without token_sha256", base({ timestamp: without(stamped, "token_sha256") })],
  ["timestamp null", base({ timestamp: null })],
  ["an unknown timestamp state", base({ timestamp: { ...stamped, status: "queued" } })],
];

describe("the page reads a day as the contract does", () => {
  it("knows the contract's chains, no more and no fewer", () => {
    expect(Object.keys(CHAIN_NAMES).sort()).toEqual([...ANCHOR_CHAINS].sort());
  });

  it.each(DAYS)("%s", (_name, day) => {
    expect(readDay(day) !== null).toBe(PublicAnchorPeriod.safeParse(day).success);
  });

  it("refuses some and accepts some, so the cases test both ways", () => {
    const accepted = DAYS.filter(([, d]) => PublicAnchorPeriod.safeParse(d).success).length;
    expect(accepted).toBeGreaterThan(5);
    expect(DAYS.length - accepted).toBeGreaterThan(20);
  });
});

const day = (period: string) => base({ period });
const LISTS: [string, unknown][] = [
  ["none", { periods: [] }],
  ["newest first", { periods: [day("2026-12-17"), day("2026-12-16")] }],
  ["oldest first", { periods: [day("2026-12-16"), day("2026-12-17")] }],
  ["a day twice", { periods: [day("2026-12-16"), day("2026-12-16")] }],
  [
    "100 days",
    {
      periods: Array.from({ length: 100 }, (_, k) =>
        day(new Date(Date.UTC(2026, 11, 16) - k * 86_400_000).toISOString().slice(0, 10)),
      ),
    },
  ],
  [
    "101 days",
    {
      periods: Array.from({ length: 101 }, (_, k) =>
        day(new Date(Date.UTC(2026, 11, 16) - k * 86_400_000).toISOString().slice(0, 10)),
      ),
    },
  ],
  ["one more key", { periods: [], next: null }],
  ["no periods", {}],
  ["periods not a list", { periods: day("2026-12-16") }],
];

describe("the page reads the list as the contract does", () => {
  it.each(LISTS)("%s", async (_name, body) => {
    const client = createApiClient(
      () =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      () => "",
    );
    const read = await publicAnchors(client).then(
      () => true,
      () => false,
    );
    expect(read).toBe(PublicAnchorsResponse.safeParse(body).success);
  });
});

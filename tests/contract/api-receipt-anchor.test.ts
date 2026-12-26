// Receipt anchoring, ADR-023 §4.1, §5.4 and §9 item 8 (docs/api-spec-v1.md §6.6e): `anchors[]` on
// both receipts and the published addresses of `GET /.well-known/levyrail-anchor-addresses.json`.
// All `planned`: a receipt served before anchoring has no `anchors`.
import {
  ActionReceiptV1,
  AnchorAddressesResponse,
  PublicReceiptV1,
  ReceiptAnchor,
  ReceiptAnchors,
} from "@levyrail/contracts/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec } from "./doc.js";
import { MockLevyrail, mockKey } from "./mock/server.js";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;

const JWS = `${"e".repeat(86)}.${"e".repeat(200)}.${"s".repeat(86)}`;
const T1 = "2026-12-16T14:00:00.000Z";
const KID_A = "lr-202612-1a2b3c4d";
const KID_B = "lr-202701-00000002";
const sig = (receipt_version: number, kid: string) => ({
  receipt_version,
  kid,
  jws: JWS,
  signed_at: T1,
});
const signed = {
  signatures: [sig(2, KID_A), sig(2, KID_B), sig(1, KID_A)],
  unsigned_reason: null,
};

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const H = (c: string) => c.repeat(64);
const anchoredBase = {
  chain: BASE,
  tx: `0x${H("a")}`,
  status: "anchored",
  block: "24681012",
  block_time: "2026-12-17T00:16:04.000Z",
};
const pendingSolana = { chain: SOLANA, tx: null, status: "pending", block: null, block_time: null };
const anchor = (receipt_version = 2, kid = KID_A, over: Record<string, unknown> = {}) => ({
  schema: "levyrail.receipt_anchor.v1",
  receipt_version,
  kid,
  period: "2026-12-16",
  tree_size: 16,
  leaf_index: 5,
  salt: H("1"),
  path: [H("2"), H("3"), H("4"), H("5")],
  root: H("6"),
  chains: [anchoredBase, pendingSolana],
  ...over,
});

const publicReceipt = {
  schema: "levyrail.public_receipt.v1",
  action_id: "01900000-0000-7000-8000-000000000001",
  type: "http.request",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "api.example.com" },
  verification: {
    checks: [{ check: "http_check", result: "pass", checked_at: "2026-12-10T10:00:00Z" }],
  },
};

let mock: MockLevyrail;
let receipt: Record<string, unknown>;
beforeAll(async () => {
  mock = new MockLevyrail();
  const url = await mock.start();
  const headers = {
    Authorization: `Bearer ${mockKey("agent", 1)}`,
    "Content-Type": "application/json",
  };
  const proposed = await fetch(`${url}/v1/actions`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": '"receipt-anchor-1"' },
    body: JSON.stringify({
      type: "http.request",
      payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "s" },
      estimate: { amount_micros: "250000", currency: "USD" },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  expect(proposed.status).toBe(201);
  const { action_id: id } = (await proposed.json()) as { action_id: string };
  const got = await fetch(`${url}/v1/actions/${id}/receipt`, { headers });
  expect(got.status).toBe(200);
  receipt = (await got.json()) as Record<string, unknown>;
});
afterAll(async () => {
  await mock.stop();
});

const both = () =>
  [
    [ActionReceiptV1, receipt],
    [PublicReceiptV1, publicReceipt],
  ] as const;

describe("anchors[] on both receipts", () => {
  it("is absent before anchoring runs, and comes only with signatures", () => {
    expect(receipt).not.toHaveProperty("anchors");
    for (const [schema, r] of both()) {
      expect(ok(schema, { ...r, ...signed })).toBe(true);
      expect(ok(schema, { ...r, ...signed, anchors: [] })).toBe(true);
      expect(ok(schema, { ...r, ...signed, anchors: [anchor()] })).toBe(true);
      expect(ok(schema, { ...r, anchors: [] })).toBe(false);
      expect(
        ok(schema, { ...r, signatures: [], unsigned_reason: "not_signed_yet", anchors: [] }),
      ).toBe(true);
    }
  });

  it("points each entry at one of the receipt's signatures, in their order", () => {
    for (const [schema, r] of both()) {
      const all = [anchor(2, KID_A), anchor(2, KID_B), anchor(1, KID_A)];
      expect(ok(schema, { ...r, ...signed, anchors: all })).toBe(true);
      // a subset keeps the order
      expect(ok(schema, { ...r, ...signed, anchors: [anchor(2, KID_A), anchor(1, KID_A)] })).toBe(
        true,
      );
      // another order, a signature the receipt does not have, the same signature twice
      expect(ok(schema, { ...r, ...signed, anchors: [anchor(1, KID_A), anchor(2, KID_A)] })).toBe(
        false,
      );
      expect(ok(schema, { ...r, ...signed, anchors: [anchor(3, KID_A)] })).toBe(false);
      expect(ok(schema, { ...r, ...signed, anchors: [anchor(1, KID_B)] })).toBe(false);
      expect(ok(schema, { ...r, ...signed, anchors: [anchor(), anchor()] })).toBe(false);
    }
    expect(ok(ReceiptAnchors, [anchor(), anchor()])).toBe(false);
  });
});

describe("ReceiptAnchor (levyrail.receipt_anchor.v1)", () => {
  it("accepts the shape of ADR-023 §4.1", () => {
    expect(ok(ReceiptAnchor, anchor())).toBe(true);
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [pendingSolana] }))).toBe(true);
    const big = { tree_size: 2 ** 20, leaf_index: 2 ** 20 - 1, path: Array(20).fill(H("2")) };
    expect(ok(ReceiptAnchor, anchor(2, KID_A, big))).toBe(true);
  });

  it("is exactly these keys", () => {
    expect(ok(ReceiptAnchor, { ...anchor(), extra: 1 })).toBe(false);
    for (const k of Object.keys(anchor())) {
      const rest = Object.fromEntries(Object.entries(anchor()).filter(([key]) => key !== k));
      expect(ok(ReceiptAnchor, rest), k).toBe(false);
    }
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { schema: "levyrail.receipt_anchor.v2" }))).toBe(
      false,
    );
  });

  it("holds a tree of a power-of-two size from 16 to 2^20, with a path of its length", () => {
    for (const [tree_size, leaf_index, n, good] of [
      [16, 15, 4, true],
      [32, 0, 5, true],
      [16, 16, 4, false],
      [16, -1, 4, false],
      [16, 5, 3, false],
      [16, 5, 5, false],
      [24, 5, 4, false],
      [24, 5, 5, false],
      [8, 5, 3, false],
      [2 ** 21, 5, 21, false],
    ] as const) {
      const a = anchor(2, KID_A, { tree_size, leaf_index, path: Array(n).fill(H("2")) });
      expect(ok(ReceiptAnchor, a), `${tree_size} ${leaf_index} ${n}`).toBe(good);
    }
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { tree_size: 16.5 }))).toBe(false);
  });

  it("writes hashes and the salt as 64 lower-case hex", () => {
    for (const bad of [H("A"), "a".repeat(63), "a".repeat(65), `0x${"a".repeat(62)}`]) {
      expect(ok(ReceiptAnchor, anchor(2, KID_A, { salt: bad })), bad).toBe(false);
      expect(ok(ReceiptAnchor, anchor(2, KID_A, { root: bad })), bad).toBe(false);
      expect(ok(ReceiptAnchor, anchor(2, KID_A, { path: [bad, H("3"), H("4"), H("5")] }))).toBe(
        false,
      );
    }
  });

  it("names a period that is a date", () => {
    for (const [period, good] of [
      ["2028-02-29", true],
      ["2026-02-29", false],
      ["2026-04-31", false],
      ["2026-12-16T00:00:00Z", false],
      ["20261216", false],
    ] as const)
      expect(ok(ReceiptAnchor, anchor(2, KID_A, { period })), period).toBe(good);
  });

  it("sorts chains by chain, one entry each, on the listed networks", () => {
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [pendingSolana, anchoredBase] }))).toBe(
      false,
    );
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [anchoredBase, anchoredBase] }))).toBe(
      false,
    );
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [] }))).toBe(false);
    for (const chain of ["eip155:1", "solana:mainnet", "eip155:8453 "])
      expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [{ ...anchoredBase, chain }] }))).toBe(
        false,
      );
    const sepolia = { ...anchoredBase, chain: "eip155:84532" };
    const devnet = { ...pendingSolana, chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" };
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [sepolia, devnet] }))).toBe(true);
  });

  it("names test networks only or mainnets only, never both (S1 of the review at 9d298259)", () => {
    const sepolia = { ...anchoredBase, chain: "eip155:84532" };
    const devnet = { ...pendingSolana, chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" };
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [anchoredBase, devnet] }))).toBe(false);
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [sepolia, pendingSolana] }))).toBe(false);
    expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [anchoredBase, pendingSolana] }))).toBe(
      true,
    );
  });

  it("shows a transaction, block and time exactly when the chain is anchored", () => {
    const solanaTx = "5".repeat(87);
    for (const [entry, good] of [
      [anchoredBase, true],
      [pendingSolana, true],
      [{ ...pendingSolana, status: "unknown" }, true],
      [{ ...anchoredBase, status: "pending" }, false],
      [{ ...anchoredBase, status: "unknown" }, false],
      [{ ...anchoredBase, tx: null }, false],
      [{ ...anchoredBase, block: null }, false],
      [{ ...anchoredBase, block_time: null }, false],
      [{ ...pendingSolana, tx: solanaTx }, false],
      [{ ...pendingSolana, status: "anchored", tx: solanaTx, block: "1", block_time: T1 }, true],
      // the transaction of the chain's family
      [{ ...anchoredBase, tx: solanaTx }, false],
      [
        { ...pendingSolana, status: "anchored", tx: `0x${H("a")}`, block: "1", block_time: T1 },
        false,
      ],
      [{ ...anchoredBase, tx: `0x${H("A")}` }, false],
      [{ ...anchoredBase, block: "01" }, false],
      [{ ...anchoredBase, block: 24681012 }, false],
      [{ ...anchoredBase, status: "failed" }, false],
      [{ ...anchoredBase, extra: 1 }, false],
      // one spelling of a receipt time (ADR-018 §2): three fractional digits and Z, nothing else
      [{ ...anchoredBase, block_time: "2026-12-17T00:16:04Z" }, false],
      [{ ...anchoredBase, block_time: "2026-12-17T00:16:04.000000Z" }, false],
      [{ ...anchoredBase, block_time: "2026-12-17T00:16:04.0Z" }, false],
      [{ ...anchoredBase, block_time: "2026-12-17T01:16:04.000+01:00" }, false],
    ] as const) {
      expect(ok(ReceiptAnchor, anchor(2, KID_A, { chains: [entry] })), JSON.stringify(entry)).toBe(
        good,
      );
    }
  });
});

describe("AnchorAddressesResponse", () => {
  const evm = { chain: BASE, address: `0x${"b".repeat(40)}`, from: T1, until: null };
  const sol = {
    chain: SOLANA,
    address: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
    from: T1,
    until: null,
  };
  const doc = (addresses: unknown[]) => ({ issuer: "https://api.levyrail.com", addresses });

  it("lists every address with its window, sorted by chain then from", () => {
    expect(ok(AnchorAddressesResponse, doc([evm, sol]))).toBe(true);
    expect(ok(AnchorAddressesResponse, doc([]))).toBe(true);
    const old = { ...evm, until: "2026-12-18T00:00:00.000Z" };
    const next = { ...evm, address: `0x${"c".repeat(40)}`, from: "2026-12-18T00:00:00.000Z" };
    expect(ok(AnchorAddressesResponse, doc([old, next, sol]))).toBe(true);
    expect(ok(AnchorAddressesResponse, doc([next, old, sol]))).toBe(false);
    expect(ok(AnchorAddressesResponse, doc([sol, evm]))).toBe(false);
  });

  it("refuses windows of one chain that overlap, and a second open entry for a chain", () => {
    const old = { ...evm, until: "2026-12-18T00:00:00.000Z" };
    const next = { ...evm, address: `0x${"c".repeat(40)}`, from: "2026-12-18T00:00:00.000Z" };
    // a closed entry and an open one: the closed one stays listed forever (ADR-023 §5.4)
    expect(ok(AnchorAddressesResponse, doc([old, next, sol]))).toBe(true);
    // the old window still open when the next one starts
    expect(
      ok(AnchorAddressesResponse, doc([{ ...old, until: "2026-12-19T00:00:00.000Z" }, next])),
    ).toBe(false);
    // two open entries for one chain
    expect(ok(AnchorAddressesResponse, doc([evm, next]))).toBe(false);
    // a gap between windows is allowed; other chains are separate
    const later = { ...next, from: "2026-12-20T00:00:00.000Z" };
    expect(ok(AnchorAddressesResponse, doc([old, later, sol]))).toBe(true);
    expect(ok(AnchorAddressesResponse, doc([old, later, { ...sol, until: null }]))).toBe(true);
  });

  it("lists test networks only or mainnets only, never both (S1 of the review at 9d298259)", () => {
    const sepolia = { ...evm, chain: "eip155:84532" };
    const devnet = { ...sol, chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" };
    expect(ok(AnchorAddressesResponse, doc([evm, devnet]))).toBe(false);
    expect(ok(AnchorAddressesResponse, doc([sepolia, sol]))).toBe(false);
    expect(ok(AnchorAddressesResponse, doc([sepolia, devnet]))).toBe(true);
  });

  it("refuses an address of another family, an empty window and extra keys", () => {
    expect(ok(AnchorAddressesResponse, doc([{ ...evm, address: sol.address }]))).toBe(false);
    expect(ok(AnchorAddressesResponse, doc([{ ...sol, address: evm.address }]))).toBe(false);
    expect(ok(AnchorAddressesResponse, doc([{ ...evm, address: `0x${"B".repeat(40)}` }]))).toBe(
      false,
    );
    expect(ok(AnchorAddressesResponse, doc([{ ...evm, until: T1 }]))).toBe(false);
    expect(ok(AnchorAddressesResponse, doc([{ ...evm, chain: "eip155:1" }]))).toBe(false);
    expect(ok(AnchorAddressesResponse, { ...doc([evm]), extra: 1 })).toBe(false);
    expect(ok(AnchorAddressesResponse, doc([{ ...evm, url: "https://x" }]))).toBe(false);
    expect(ok(AnchorAddressesResponse, { addresses: [evm] })).toBe(false);
  });
});

describe("the spec says the same (§6.6e)", () => {
  it("documents anchors[] as planned and the addresses route as served, with its 503", () => {
    const spec = loadSpec();
    const flat = spec.replace(/\s+/g, " ");
    expect(spec).toContain(
      "### 6.6e Receipt anchoring (ADR-023, ADR-035; `anchors[]` is `planned`)",
    );
    expect(spec).not.toContain("`GET /.well-known/levyrail-anchor-addresses.json` (`planned`");
    expect(flat).toContain(
      "answers `503 service_unavailable` with `Cache-Control: no-store` and a constant `Retry-After`: never an empty or trimmed list",
    );
    for (const chain of [
      "eip155:8453",
      "eip155:84532",
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    ])
      expect(spec).toContain(`\`${chain}\``);
  });
});

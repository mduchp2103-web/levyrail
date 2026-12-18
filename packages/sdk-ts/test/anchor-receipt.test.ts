// verifyReceiptAnchors and key_revoked_anchored_before (ADR-023 §4.2, §4.3, §9 item 4): the shared
// vectors of tests/contract/fixtures/receipt-anchors/verdicts.json (the on-chain result as an
// input), then the whole path with real Merkle proofs and a fake JSON-RPC: an anchor older than
// the key's untrusted_from raises the result, one between untrusted_from and revoked_at does not.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  evmAnchorData,
  inclusionPath,
  leafHash,
  parseAnchorEntry,
  treeHash,
  verifyReceiptAnchors,
  verifyReceiptSignatures,
} from "../src/index.js";
import { verdictWith } from "../src/receipt/verdict.js";

const read = (path: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../../tests/contract/fixtures/${path}`, import.meta.url), "utf8"),
  );
interface Case {
  readonly name: string;
  readonly receipt: Record<string, unknown>;
  readonly jwks: string;
  readonly expected_issuer: string;
  readonly raised: readonly boolean[];
  readonly expected: Record<string, unknown>;
}
const { cases } = read("receipt-anchors/verdicts.json") as { cases: Case[] };
const { jwks: JWKS } = read("signed-receipts/jws.json") as { jwks: Record<string, unknown> };
const MAIN = JWKS["main"];
const byName = (name: string): Case => {
  const c = cases.find((x) => x.name === name);
  if (c === undefined) throw new Error(`no vector ${name}`);
  return c;
};

describe("the verdict with key_revoked_anchored_before (shared vectors)", () => {
  it.each(cases)("$name → $expected.result", async (c) => {
    const v = await verdictWith(
      c.receipt,
      JWKS[c.jwks],
      { expectedIssuer: c.expected_issuer },
      c.raised,
    );
    const got: Record<string, unknown> = { result: v.result, receipt_version: v.receipt_version };
    if (v.signed_result !== undefined) got.signed_result = v.signed_result;
    if (v.fields !== undefined) got.fields = v.fields;
    if (v.earlier_revoked !== undefined) got.earlier_revoked = v.earlier_revoked;
    expect(got).toEqual(c.expected);
    const signed = ["valid", "valid_key_retired", "key_revoked_anchored_before"];
    expect(v.payload !== undefined, c.name).toBe(
      [...signed, "older_version_signed"].includes(v.result),
    );
    expect(v.earlier_revoked !== undefined, c.name).toBe(signed.includes(v.result));
  });
});

// The whole path: a 16-leaf tree holding the receipt's JWSs, a Base record, a fake RPC.
const ADDR = `0x${"ab".repeat(20)}`;
const OTHER_ADDR = `0x${"aa".repeat(20)}`;
const TX = `0x${"cd".repeat(32)}`;
const BLOCK_HASH = `0x${"ef".repeat(32)}`;
const BASE = "eip155:8453";
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const salt = (i: number) => (i + 1).toString(16).padStart(2, "0").repeat(32);
const ascii = (s: string) => new TextEncoder().encode(s);
const seconds = (iso: string) => Date.parse(iso) / 1000;

/** The receipt with an anchor entry for each listed signature, all in one tree anchored on Base. */
const anchored = async (receipt: Record<string, unknown>, which: readonly number[]) => {
  const sigs = receipt["signatures"] as { jws: string; kid: string; receipt_version: number }[];
  // a signature's leaf is salt ‖ JWS (ADR-023 §2.1); the rest are dummy leaves
  const leaves = await Promise.all(
    Array.from({ length: 16 }, (_, i) => {
      const s = sigs[i];
      return s === undefined
        ? leafHash(ascii(`dummy ${String(i)}`))
        : leafHash(new Uint8Array([...Buffer.from(salt(i), "hex"), ...ascii(s.jws)]));
    }),
  );
  const root = hex(await treeHash(leaves));
  const anchors = await Promise.all(
    which.map(async (i) => {
      const s = sigs[i] as { jws: string; kid: string; receipt_version: number };
      return {
        schema: "levyrail.receipt_anchor.v1",
        receipt_version: s.receipt_version,
        kid: s.kid,
        period: "2026-12-05",
        tree_size: 16,
        leaf_index: i,
        salt: salt(i),
        path: (await inclusionPath(i, leaves)).map(hex),
        root,
        chains: [
          {
            chain: BASE,
            tx: TX,
            status: "anchored",
            block: "100",
            block_time: "2026-12-05T00:00:00.000Z",
          },
        ],
      };
    }),
  );
  return { ...receipt, anchors };
};

/** A fake Base RPC whose record is the given anchor's, sent by ADDR in a block at `blockTime`. */
const baseRpc =
  (anchor: unknown, blockTime: string): typeof fetch =>
  (_url, init) => {
    const req = JSON.parse(init?.body as string) as {
      id: number;
      method: string;
      params: unknown[];
    };
    const entry = parseAnchorEntry(anchor);
    if (entry === null) throw new Error("not an anchor entry");
    const results: Record<string, unknown> = {
      eth_chainId: "0x2105",
      eth_getTransactionByHash: {
        hash: TX,
        from: ADDR,
        to: ADDR,
        value: "0x0",
        input: evmAnchorData(entry),
        blockNumber: "0x64",
        blockHash: BLOCK_HASH,
      },
      eth_getTransactionReceipt: {
        status: "0x1",
        transactionHash: TX,
        blockHash: BLOCK_HASH,
        blockNumber: "0x64",
      },
    };
    const result =
      req.method === "eth_getBlockByNumber"
        ? req.params[0] === "finalized"
          ? { number: "0x70" }
          : { number: "0x64", hash: BLOCK_HASH, timestamp: `0x${seconds(blockTime).toString(16)}` }
        : results[req.method];
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result })));
  };
const trust = (f: typeof fetch, addresses = [{ address: ADDR, from: "2026-12-01T00:00:00Z" }]) => ({
  chains: { [BASE]: { rpcUrl: "https://rpc.example", addresses } },
  fetch: f,
});

describe("verifyReceiptAnchors (ADR-023 §4.2, §4.3)", () => {
  const revoked = byName("a revoked key anchored before untrusted_from").receipt;

  it("raises a revoked key's signature anchored before untrusted_from, and the verdict with it", async () => {
    const receipt = await anchored(revoked, [0]);
    const anchor = (receipt.anchors as unknown[])[0];
    const a = await verifyReceiptAnchors(
      receipt,
      MAIN,
      trust(baseRpc(anchor, "2026-12-05T12:00:00Z")),
    );
    expect(a.signatures).toHaveLength(1);
    const s = a.signatures[0];
    expect(s?.proof?.result).toBe("included");
    expect(s?.chains).toEqual([
      {
        chain: BASE,
        status: "anchored",
        result: "anchored",
        block_time: "2026-12-05T12:00:00.000Z",
        block: "100",
      },
    ]);
    expect([s?.signature, s?.existed_by, s?.existed_by_chain]).toEqual([
      "key_revoked_anchored_before",
      "2026-12-05T12:00:00.000Z",
      BASE,
    ]);
    const v = await verifyReceiptSignatures(receipt, MAIN, { anchors: a });
    expect([v.result, v.receipt_version, v.payload !== undefined]).toEqual([
      "key_revoked_anchored_before",
      1,
      true,
    ]);
    // without the anchors, the same receipt stays key_revoked
    expect((await verifyReceiptSignatures(receipt, MAIN)).result).toBe("key_revoked");
  });

  it("does not raise it for an anchor between untrusted_from and revoked_at, or at untrusted_from", async () => {
    const receipt = await anchored(revoked, [0]);
    const anchor = (receipt.anchors as unknown[])[0];
    // the test JWKS: untrusted_from 2026-12-10, revoked_at 2026-12-20
    for (const t of ["2026-12-15T00:00:00Z", "2026-12-10T00:00:00Z"]) {
      const a = await verifyReceiptAnchors(receipt, MAIN, trust(baseRpc(anchor, t)));
      expect([a.signatures[0]?.signature, a.signatures[0]?.existed_by]).toEqual([
        "key_revoked",
        new Date(t).toISOString(),
      ]);
      expect((await verifyReceiptSignatures(receipt, MAIN, { anchors: a })).result).toBe(
        "key_revoked",
      );
    }
  });

  it("never counts chains[] alone: a chain the caller gives no RPC for is not_checked", async () => {
    const receipt = await anchored(revoked, [0]);
    const a = await verifyReceiptAnchors(receipt, MAIN);
    expect(a.signatures[0]?.chains).toEqual([
      { chain: BASE, status: "anchored", result: "not_checked" },
    ]);
    expect([a.signatures[0]?.signature, a.signatures[0]?.existed_by]).toEqual([
      "key_revoked",
      null,
    ]);
  });

  it("tries each trusted address of the chain until one is the record's sender", async () => {
    const receipt = await anchored(revoked, [0]);
    const f = baseRpc((receipt.anchors as unknown[])[0], "2026-12-05T00:00:00Z");
    const two = [
      { address: OTHER_ADDR, from: "2026-12-01T00:00:00Z" },
      { address: ADDR, from: "2026-12-01T00:00:00Z" },
    ];
    expect(
      (await verifyReceiptAnchors(receipt, MAIN, trust(f, two))).signatures[0]?.chains[0]?.result,
    ).toBe("anchored");
    const none = [{ address: OTHER_ADDR, from: "2026-12-01T00:00:00Z" }];
    expect(
      (await verifyReceiptAnchors(receipt, MAIN, trust(f, none))).signatures[0]?.chains[0]?.result,
    ).toBe("wrong_sender");
  });

  it("reads only the caller's RPC: never the anchor-addresses document, nor a URL or address in the receipt", async () => {
    const WELL_KNOWN = "https://api.levyrail.test/.well-known/levyrail-anchor-addresses.json";
    const base = await anchored(revoked, [0]);
    const [first] = base.anchors as Record<string, unknown>[];
    // hints a hostile receipt could carry; none of them may be read or trusted
    const receipt = { ...base, anchor_addresses_url: WELL_KNOWN, anchor_address: ADDR };
    const seen: { url: string; method: string | undefined; rpc: string }[] = [];
    const rpc = baseRpc(first, "2026-12-05T12:00:00Z");
    const spy: typeof fetch = (url, init) => {
      const body = JSON.parse(init?.body as string) as { jsonrpc: string };
      seen.push({
        url: url instanceof Request ? url.url : url.toString(),
        method: init?.method,
        rpc: body.jsonrpc,
      });
      return rpc(url, init);
    };
    const globalSpy = vi.spyOn(globalThis, "fetch");
    try {
      // the trusted address comes only from the options: the receipt naming ADDR changes nothing
      const other = [{ address: OTHER_ADDR, from: "2026-12-01T00:00:00Z" }];
      const a = await verifyReceiptAnchors(receipt, MAIN, trust(spy, other));
      expect(a.signatures[0]?.chains[0]?.result).toBe("wrong_sender");
      const b = await verifyReceiptAnchors(receipt, MAIN, trust(spy));
      expect(b.signatures[0]?.chains[0]?.result).toBe("anchored");
      expect(seen.length).toBeGreaterThan(0);
      for (const r of seen) {
        expect(r).toEqual({ url: "https://rpc.example", method: "POST", rpc: "2.0" });
      }
      const before = seen.length;
      // an entry naming its own RPC or addresses is out of form: nothing is read for it
      const hostile = {
        ...receipt,
        anchors: [
          {
            ...first,
            chains: (first?.["chains"] as Record<string, unknown>[]).map((c) => ({
              ...c,
              rpc_url: WELL_KNOWN,
            })),
          },
          { ...first, anchor_addresses: WELL_KNOWN },
        ],
      };
      const h = await verifyReceiptAnchors(hostile, MAIN, trust(spy));
      expect(h.signatures.map((x) => [x.chains, x.existed_by])).toEqual([[[], null]]);
      // without chains in the options nothing is read, even with a fetch given
      await verifyReceiptAnchors(receipt, MAIN, { fetch: spy });
      await verifyReceiptAnchors(receipt, MAIN);
      expect(seen.length).toBe(before);
      expect(globalSpy).not.toHaveBeenCalled();
    } finally {
      globalSpy.mockRestore();
    }
  });

  it("shares existed_by between signatures with equal payload bytes whose signature checked out", async () => {
    // entry 0 by the revoked key, entry 1 by the active key, same payload; only entry 1 anchored
    const both = byName("valid beside revoked anchored: valid").receipt;
    const receipt = await anchored(both, [1]);
    const f = baseRpc((receipt.anchors as unknown[])[0], "2026-12-05T00:00:00Z");
    const a = await verifyReceiptAnchors(receipt, MAIN, trust(f));
    expect(a.signatures.map((s) => [s.signature, s.proof?.result ?? null, s.existed_by])).toEqual([
      ["key_revoked_anchored_before", null, "2026-12-05T00:00:00.000Z"],
      ["valid", "included", "2026-12-05T00:00:00.000Z"],
    ]);
    // a JWS with a broken signature over the same payload lends nothing
    const sigs = both["signatures"] as { jws: string }[];
    const broken = sigs[1]?.jws.replace(/.$/, (c) => (c === "A" ? "B" : "A")) ?? "";
    const forged = await anchored(
      { ...both, signatures: [sigs[0], { ...sigs[1], jws: broken }] },
      [1],
    );
    const g = await verifyReceiptAnchors(
      forged,
      MAIN,
      trust(baseRpc((forged.anchors as unknown[])[0], "2026-12-05T00:00:00Z")),
    );
    expect(g.signatures.map((s) => [s.signature, s.existed_by])).toEqual([
      ["key_revoked", null],
      ["invalid_signature", null],
    ]);
  });

  it("gives results for a receipt out of form, never a throw", async () => {
    for (const r of [null, 7, {}, { signatures: "x" }, { signatures: [null], anchors: "x" }])
      for (const s of (await verifyReceiptAnchors(r, MAIN)).signatures)
        expect([s.signature, s.proof, s.chains, s.existed_by]).toEqual([
          "malformed",
          null,
          [],
          null,
        ]);
    const receipt = await anchored(revoked, [0]);
    const twice = {
      ...receipt,
      anchors: [...(receipt.anchors as unknown[]), ...(receipt.anchors as unknown[])],
    };
    expect((await verifyReceiptAnchors(twice, MAIN)).signatures[0]?.proof).toEqual({
      result: "malformed",
    });
  });

  it("takes as anchors only its own result for this same receipt and JWKS", async () => {
    const receipt = await anchored(revoked, [0]);
    const a = await verifyReceiptAnchors(receipt, MAIN);
    const copy = JSON.parse(JSON.stringify(a)) as typeof a;
    for (const [r, j, anchors] of [
      [receipt, MAIN, copy],
      [{ ...receipt }, MAIN, a],
      [receipt, { ...(MAIN as object) }, a],
    ] as const)
      await expect(verifyReceiptSignatures(r, j, { anchors })).rejects.toThrow(TypeError);
  });

  it("throws for chains out of form, which are the caller's", async () => {
    const receipt = await anchored(revoked, [0]);
    for (const chains of [7, { [BASE]: { rpcUrl: "https://r", addresses: [] } }])
      await expect(
        verifyReceiptAnchors(receipt, MAIN, { chains } as unknown as Parameters<
          typeof verifyReceiptAnchors
        >[2]),
      ).rejects.toThrow(TypeError);
  });
});

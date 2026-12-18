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
  (anchor: unknown, blockTime: string, tx = TX): typeof fetch =>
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
        hash: tx,
        from: ADDR,
        to: ADDR,
        value: "0x0",
        input: evmAnchorData(entry),
        blockNumber: "0x64",
        blockHash: BLOCK_HASH,
      },
      eth_getTransactionReceipt: {
        status: "0x1",
        transactionHash: tx,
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
    // the first that is not wrong_sender stands: a later address never overwrites it (review S5)
    expect(
      (await verifyReceiptAnchors(receipt, MAIN, trust(f, [...two].reverse()))).signatures[0]
        ?.chains[0]?.result,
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
      const hostileEntries = [
        {
          ...first,
          chains: (first?.["chains"] as Record<string, unknown>[]).map((c) => ({
            ...c,
            rpc_url: WELL_KNOWN,
          })),
        },
        { ...first, anchor_addresses: WELL_KNOWN },
      ];
      // each alone: two entries with the same labels would be malformed for that reason only
      for (const entry of hostileEntries) {
        const h = await verifyReceiptAnchors({ ...receipt, anchors: [entry] }, MAIN, trust(spy));
        expect(
          h.signatures.map((x) => [x.proof?.result, x.chains, x.existed_by]),
          JSON.stringify(Object.keys(entry)),
        ).toEqual([["malformed", [], null]]);
      }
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

  it("a revoked key lends its anchor only from before its own untrusted_from (review B1)", async () => {
    // entry 0 by the revoked key (untrusted_from 12-10), entry 1 by a second key revoked here
    // with untrusted_from 12-01; only entry 1 is anchored, at 12-05: whoever held key 1 from 12-01
    // could have made and anchored those bytes, so entry 0 is not raised by that anchor
    const both = byName("valid beside revoked anchored: valid").receipt;
    const sigs = both["signatures"] as { kid: string }[];
    const second = sigs[1]?.kid;
    const keys = (MAIN as { keys: Record<string, unknown>[] }).keys.map((k) =>
      k["kid"] === second
        ? {
            ...k,
            status: "revoked",
            untrusted_from: "2026-12-01T00:00:00.000Z",
            revoked_at: "2026-12-20T00:00:00.000Z",
          }
        : k,
    );
    const jwks = { ...(MAIN as Record<string, unknown>), keys };
    const receipt = await anchored(both, [1]);
    const at = async (t: string) =>
      verifyReceiptAnchors(
        receipt,
        jwks,
        trust(baseRpc((receipt.anchors as unknown[])[0], t), [
          { address: ADDR, from: "2026-11-01T00:00:00Z" },
        ]),
      );
    const late = await at("2026-12-05T00:00:00Z");
    expect(late.signatures.map((s) => [s.signature, s.existed_by])).toEqual([
      ["key_revoked", "2026-12-05T00:00:00.000Z"],
      ["key_revoked", "2026-12-05T00:00:00.000Z"],
    ]);
    expect((await verifyReceiptSignatures(receipt, jwks, { anchors: late })).result).toBe(
      "key_revoked",
    );
    // the same anchor before key 1's own untrusted_from is lent, and raises both
    const early = await at("2026-11-30T00:00:00Z");
    expect(early.signatures.map((s) => [s.signature, s.existed_by])).toEqual([
      ["key_revoked_anchored_before", "2026-11-30T00:00:00.000Z"],
      ["key_revoked_anchored_before", "2026-11-30T00:00:00.000Z"],
    ]);
  });

  it("fails closed: an on-chain answer that is not a final, matching record from a trusted sender raises nothing", async () => {
    const receipt = await anchored(revoked, [0]);
    const anchor = (receipt.anchors as unknown[])[0];
    const good = baseRpc(anchor, "2026-12-05T00:00:00Z");
    const patched =
      (patch: (method: string, result: unknown) => unknown): typeof fetch =>
      async (url, init) => {
        const req = JSON.parse(init?.body as string) as { id: number; method: string };
        const res = (await (await good(url, init)).json()) as { result: unknown };
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: req.id, result: patch(req.method, res.result) }),
        );
      };
    const tx = (over: Record<string, unknown>) =>
      patched((m, r) => (m === "eth_getTransactionByHash" ? { ...(r as object), ...over } : r));
    const cases: [string, typeof fetch, string][] = [
      ["HTTP 500", () => Promise.resolve(new Response("", { status: 500 })), "source_error"],
      ["a broken answer", patched(() => "0xnot"), "source_error"],
      ["not final yet", patched((m, r) => (m === "eth_getBlockByNumber" && (r as { number: string }).number === "0x70" ? { number: "0x10" } : r)), "not_final"], // prettier-ignore
      ["a failed transaction", patched((m, r) => (m === "eth_getTransactionReceipt" ? { ...(r as object), status: "0x0" } : r)), "failed_tx"], // prettier-ignore
      ["another record", tx({ input: `0x4c524131${"00".repeat(40)}` }), "wrong_data"],
      ["another sender", tx({ from: OTHER_ADDR }), "wrong_sender"],
    ];
    for (const [name, f, result] of cases) {
      const a = await verifyReceiptAnchors(receipt, MAIN, trust(f));
      const s = a.signatures[0];
      expect([s?.chains[0]?.result, s?.signature, s?.existed_by], name).toEqual([
        result,
        "key_revoked",
        null,
      ]);
      expect((await verifyReceiptSignatures(receipt, MAIN, { anchors: a })).result, name).toBe(
        "key_revoked",
      );
    }
  });

  it("raises nothing for a revoked key without a usable untrusted_from", async () => {
    const receipt = await anchored(revoked, [0]);
    const f = baseRpc((receipt.anchors as unknown[])[0], "2026-12-05T00:00:00Z");
    const kid = (revoked["signatures"] as { kid: string }[])[0]?.kid;
    // the last: later than the key's revoked_at (2026-12-20), which ADR-018a never allows
    for (const untrusted of [
      undefined,
      null,
      "2026-12-10",
      "not a time",
      7,
      "2026-12-21T00:00:00Z",
    ]) {
      const keys = (MAIN as { keys: Record<string, unknown>[] }).keys.map((k) => {
        if (k["kid"] !== kid) return k;
        const rest = Object.fromEntries(Object.entries(k).filter(([n]) => n !== "untrusted_from"));
        return untrusted === undefined ? rest : { ...rest, untrusted_from: untrusted };
      });
      const jwks = { ...(MAIN as Record<string, unknown>), keys };
      const a = await verifyReceiptAnchors(receipt, jwks, trust(f));
      expect([a.signatures[0]?.signature, a.signatures[0]?.existed_by], String(untrusted)).toEqual([
        "key_revoked",
        "2026-12-05T00:00:00.000Z",
      ]);
    }
  });

  it("reads an address again for each of its windows (delta review 1)", async () => {
    const receipt = await anchored(revoked, [0]);
    const f = baseRpc((receipt.anchors as unknown[])[0], "2026-12-05T00:00:00Z");
    const windows = [
      { address: ADDR, from: "2026-11-01T00:00:00Z", until: "2026-11-10T00:00:00Z" },
      { address: ADDR, from: "2026-12-01T00:00:00Z" },
    ];
    const a = await verifyReceiptAnchors(receipt, MAIN, trust(f, windows));
    expect([a.signatures[0]?.chains[0]?.result, a.signatures[0]?.signature]).toEqual([
      "anchored",
      "key_revoked_anchored_before",
    ]);
  });

  it("raises nothing for a revoked key with untrusted_from but no revoked_at (delta review 4)", async () => {
    const receipt = await anchored(revoked, [0]);
    const f = baseRpc((receipt.anchors as unknown[])[0], "2026-12-05T00:00:00Z");
    const kid = (revoked["signatures"] as { kid: string }[])[0]?.kid;
    const keys = (MAIN as { keys: Record<string, unknown>[] }).keys.map((k) =>
      k["kid"] !== kid
        ? k
        : Object.fromEntries(Object.entries(k).filter(([n]) => n !== "revoked_at")),
    );
    const a = await verifyReceiptAnchors(
      receipt,
      { ...(MAIN as Record<string, unknown>), keys },
      trust(f),
    );
    expect(a.signatures[0]?.signature).toBe("key_revoked");
  });

  it("counts a trusted address from its from (inclusive) until its until (exclusive)", async () => {
    const receipt = await anchored(revoked, [0]);
    const at = (t: string) => baseRpc((receipt.anchors as unknown[])[0], t);
    const window = [{ address: ADDR, from: "2026-12-03T00:00:00Z", until: "2026-12-06T00:00:00Z" }];
    const cases: [string, string][] = [
      ["2026-12-03T00:00:00Z", "anchored"],
      ["2026-12-05T23:59:59Z", "anchored"],
      ["2026-12-06T00:00:00Z", "wrong_sender"],
      ["2026-12-02T23:59:59Z", "wrong_sender"],
    ];
    for (const [t, result] of cases) {
      const a = await verifyReceiptAnchors(receipt, MAIN, trust(at(t), window));
      expect([a.signatures[0]?.chains[0]?.result, a.signatures[0]?.signature], t).toEqual([
        result,
        result === "anchored" ? "key_revoked_anchored_before" : "key_revoked",
      ]);
    }
  });

  it("takes the earliest anchored block over equal payloads; a failing one is skipped", async () => {
    // entries 0 (revoked key) and 1 (active key), same payload, each with its own anchor entry
    const both = byName("valid beside revoked anchored: valid").receipt;
    const made = await anchored(both, [0, 1]);
    const [a0, first1] = made.anchors as Record<string, unknown>[];
    // another period: another record on chain (the same tree, so the proof still holds)
    const TX1 = `0x${"ce".repeat(32)}`;
    const a1 = {
      ...first1,
      period: "2026-12-03",
      chains: (first1?.["chains"] as Record<string, unknown>[]).map((c) => ({ ...c, tx: TX1 })),
    };
    const receipt = { ...made, anchors: [a0, a1] };
    // one RPC for both records: the calls of one check run in turn, so a call that names no
    // transaction (the block reads) belongs to the last one named; the second check's
    // eth_chainId is served under the first's transaction, which is harmless for these cases
    const f = (fail: string | null): typeof fetch => {
      let current = TX;
      return (url, init) => {
        const call = JSON.parse(init?.body as string) as { params: unknown[] };
        if (call.params.includes(TX1)) current = TX1;
        else if (call.params.includes(TX)) current = TX;
        const one = current;
        if (one === fail) return Promise.resolve(new Response("", { status: 500 }));
        return one === TX1
          ? baseRpc(a1, "2026-12-04T00:00:00Z", TX1)(url, init)
          : baseRpc(a0, "2026-12-08T00:00:00Z")(url, init);
      };
    };
    const earliest = await verifyReceiptAnchors(receipt, MAIN, trust(f(null)));
    expect(earliest.signatures.map((s) => [s.signature, s.existed_by])).toEqual([
      ["key_revoked_anchored_before", "2026-12-04T00:00:00.000Z"],
      ["valid", "2026-12-04T00:00:00.000Z"],
    ]);
    const oneFails = await verifyReceiptAnchors(receipt, MAIN, trust(f(TX1)));
    expect(
      oneFails.signatures.map((s) => [s.signature, s.existed_by, s.chains[0]?.result]),
    ).toEqual([
      ["key_revoked_anchored_before", "2026-12-08T00:00:00.000Z", "anchored"],
      ["valid", "2026-12-08T00:00:00.000Z", "source_error"],
    ]);
  });

  it("refuses out-of-form trust before any read, even for a receipt without anchors (review S5)", async () => {
    const ok = { address: ADDR, from: "2026-12-01T00:00:00Z" };
    const bad: [string, Record<string, unknown>][] = [
      ["a from that is no time", { ...ok, from: "soon" }],
      ["an until that is no time", { ...ok, until: "later" }],
      [
        "a Solana address on Base",
        { ...ok, address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" },
      ],
      ["an address that is no string", { ...ok, address: 7 }],
    ];
    let calls = 0;
    const f: typeof fetch = () => {
      calls += 1;
      return Promise.reject(new Error("no read expected"));
    };
    for (const [name, a] of bad)
      await expect(
        verifyReceiptAnchors({}, MAIN, trust(f, [ok, a] as never)),
        name,
      ).rejects.toThrow(TypeError);
    const http = {
      chains: { [BASE]: { rpcUrl: "http://rpc.example", addresses: [ok] } },
      fetch: f,
    };
    await expect(verifyReceiptAnchors({}, MAIN, http)).rejects.toThrow(TypeError);
    expect(calls).toBe(0);
  });

  it("reads the chain only for a signature that checked out, and once per record and address (review S4)", async () => {
    const both = byName("valid beside revoked anchored: valid").receipt;
    const sigs = both["signatures"] as { jws: string }[];
    const receipt = await anchored(both, [0, 1]);
    const methods: string[] = [];
    const counted =
      (f: typeof fetch): typeof fetch =>
      (url, init) => {
        methods.push((JSON.parse(init?.body as string) as { method: string }).method);
        return f(url, init);
      };
    const f = counted(baseRpc((receipt.anchors as unknown[])[0], "2026-12-05T00:00:00Z"));
    // two entries, one record: one read of the transaction for both
    const a = await verifyReceiptAnchors(receipt, MAIN, trust(f));
    expect(a.signatures.map((x) => x.chains[0]?.result)).toEqual(["anchored", "anchored"]);
    expect(methods.filter((m) => m === "eth_getTransactionByHash")).toHaveLength(1);
    // a JWS whose signature does not check out is never read for, though its proof is included
    methods.length = 0;
    const broken = sigs[1]?.jws.replace(/.$/, (c) => (c === "A" ? "B" : "A")) ?? "";
    const forged = await anchored({ ...both, signatures: [{ ...sigs[1], jws: broken }] }, [0]);
    const g = await verifyReceiptAnchors(forged, MAIN, trust(f));
    expect([
      g.signatures[0]?.signature,
      g.signatures[0]?.proof?.result,
      g.signatures[0]?.chains,
    ]).toEqual(["invalid_signature", "included", []]);
    expect(methods).toEqual([]);
  });

  it("raises nothing from an anchor over another payload (Python review S1)", async () => {
    const receipt = await anchored(byName("v1 by a revoked key anchored, v2 valid").receipt, [1]);
    const f = baseRpc((receipt.anchors as unknown[])[0], "2026-12-05T00:00:00Z");
    const a = await verifyReceiptAnchors(receipt, MAIN, trust(f));
    expect([a.signatures[0]?.signature, a.signatures[0]?.existed_by]).toEqual([
      "key_revoked",
      null,
    ]);
    expect(a.signatures[1]?.chains[0]?.result).toBe("anchored");
  });

  it("never reads for a proof that is not included (Python review S2)", async () => {
    const receipt = await anchored(revoked, [0]);
    const first = (receipt.anchors as Record<string, unknown>[])[0];
    const good = baseRpc(first, "2026-12-05T00:00:00Z");
    let calls = 0;
    const counted: typeof fetch = (url, init) => {
      calls += 1;
      return good(url, init);
    };
    const bad = { ...receipt, anchors: [{ ...first, salt: "ff".repeat(32) }] };
    const s = (await verifyReceiptAnchors(bad, MAIN, trust(counted))).signatures[0];
    expect([s?.proof?.result, s?.chains, s?.signature]).toEqual([
      "not_included",
      [],
      "key_revoked",
    ]);
    expect(calls).toBe(0);
  });

  it("neither raises nor lends from a block exactly at an untrusted_from (Python review S3)", async () => {
    const both = byName("valid beside revoked anchored: valid").receipt;
    const receipt = await anchored(both, [1]);
    const early = [{ address: ADDR, from: "2026-11-01T00:00:00Z" }];
    const at = (t: string) => baseRpc((receipt.anchors as unknown[])[0], t);
    // a valid lender at exactly the revoked row's untrusted_from (2026-12-10)
    const a = await verifyReceiptAnchors(receipt, MAIN, trust(at("2026-12-10T00:00:00Z"), early));
    expect(a.signatures[0]?.signature).toBe("key_revoked");
    // a revoked lender at exactly its own untrusted_from (2026-12-01)
    const second = (both["signatures"] as { kid: string }[])[1]?.kid;
    const keys = (MAIN as { keys: Record<string, unknown>[] }).keys.map((k) =>
      k["kid"] === second
        ? {
            ...k,
            status: "revoked",
            untrusted_from: "2026-12-01T00:00:00.000Z",
            revoked_at: "2026-12-20T00:00:00.000Z",
          }
        : k,
    );
    const jwks = { ...(MAIN as Record<string, unknown>), keys };
    const b = await verifyReceiptAnchors(receipt, jwks, trust(at("2026-12-01T00:00:00Z"), early));
    expect(b.signatures.map((s) => s.signature)).toEqual(["key_revoked", "key_revoked"]);
  });

  it("reads again for another record, transaction or window (Python review S4)", async () => {
    const both = byName("valid beside revoked anchored: valid").receipt;
    const made = await anchored(both, [0, 1]);
    const [a0, first1] = made.anchors as Record<string, unknown>[];
    const good = baseRpc(a0, "2026-12-05T00:00:00Z");
    const methods: string[] = [];
    const counted: typeof fetch = (url, init) => {
      methods.push((JSON.parse(init?.body as string) as { method: string }).method);
      return good(url, init);
    };
    // another period under the same transaction
    const a1 = { ...first1, period: "2026-12-03" };
    const p = await verifyReceiptAnchors({ ...made, anchors: [a0, a1] }, MAIN, trust(counted));
    expect(p.signatures.map((s) => s.chains[0]?.result)).toEqual(["anchored", "wrong_data"]);
    expect(methods.filter((m) => m === "eth_getTransactionByHash")).toHaveLength(2);
    // another root of the same size under the same transaction and period
    const sigs = both["signatures"] as { jws: string; kid: string; receipt_version: number }[];
    const leaves = await Promise.all(
      Array.from({ length: 16 }, (_, i) => {
        const s = sigs[i];
        return s === undefined
          ? leafHash(ascii(`other filler ${String(i)}`))
          : leafHash(new Uint8Array([...Buffer.from(salt(i), "hex"), ...ascii(s.jws)]));
      }),
    );
    const r1 = {
      ...first1,
      path: (await inclusionPath(1, leaves)).map(hex),
      root: hex(await treeHash(leaves)),
    };
    expect(r1.root).not.toBe(a0?.["root"]);
    const r = await verifyReceiptAnchors({ ...made, anchors: [a0, r1] }, MAIN, trust(good));
    expect(r.signatures.map((s) => [s.proof?.result, s.chains[0]?.result])).toEqual([
      ["included", "anchored"],
      ["included", "wrong_data"],
    ]);
    // the same record under another transaction the RPC does not know
    const TX1 = `0x${"ce".repeat(32)}`;
    const t1 = {
      ...first1,
      chains: (first1?.["chains"] as Record<string, unknown>[]).map((c) => ({ ...c, tx: TX1 })),
    };
    const t = await verifyReceiptAnchors({ ...made, anchors: [a0, t1] }, MAIN, trust(good));
    expect(t.signatures[0]?.chains[0]?.result).toBe("anchored");
    expect(t.signatures[1]?.chains[0]?.result).not.toBe("anchored");
    // one address in two windows that differ only in until, or only in from
    const one = await anchored(revoked, [0]);
    const f = baseRpc((one.anchors as unknown[])[0], "2026-12-05T00:00:00Z");
    for (const windows of [
      [
        { address: ADDR, from: "2026-12-01T00:00:00Z", until: "2026-12-03T00:00:00Z" },
        { address: ADDR, from: "2026-12-01T00:00:00Z" },
      ],
      [
        { address: ADDR, from: "2026-12-06T00:00:00Z" },
        { address: ADDR, from: "2026-12-01T00:00:00Z" },
      ],
    ]) {
      const w = await verifyReceiptAnchors(one, MAIN, trust(f, windows));
      expect(w.signatures[0]?.chains[0]?.result, JSON.stringify(windows)).toBe("anchored");
    }
  });

  it("binds the result to the inputs at entry: a change after the check raises nothing, a change during it is not read (Codex CX15-1664)", async () => {
    const fresh = async () => {
      const receipt = structuredClone(await anchored(revoked, [0])) as Record<string, unknown>;
      const jwks = structuredClone(MAIN) as { keys: Record<string, unknown>[] };
      return { receipt, jwks };
    };
    const kid = (revoked["signatures"] as { kid: string }[])[0]?.kid;
    const keyOf = (jwks: { keys: Record<string, unknown>[] }) =>
      jwks.keys.find((k) => k["kid"] === kid) as Record<string, unknown>;
    const check = async (
      receipt: Record<string, unknown>,
      jwks: unknown,
      f: typeof fetch,
      issuer?: string,
    ) => {
      const a = await verifyReceiptAnchors(receipt, jwks, trust(f));
      return verifyReceiptSignatures(receipt, jwks, {
        anchors: a,
        ...(issuer === undefined ? {} : { expectedIssuer: issuer }),
      });
    };
    const rpc = (r: Record<string, unknown>) =>
      baseRpc((r["anchors"] as unknown[])[0], "2026-12-05T00:00:00Z");
    // unchanged: raised
    {
      const { receipt, jwks } = await fresh();
      expect((await check(receipt, jwks, rpc(receipt))).result).toBe("key_revoked_anchored_before");
    }
    const stale: [
      string,
      (r: Record<string, unknown>, j: { keys: Record<string, unknown>[] }) => void,
    ][] = [
      [
        "the key's untrusted_from moved earlier",
        (_r, j) => (keyOf(j)["untrusted_from"] = "2026-11-01T00:00:00.000Z"),
      ],
      [
        "the signature's JWS replaced",
        (r) => {
          const sigs = r["signatures"] as Record<string, unknown>[];
          const other = (
            byName("v1 by a revoked key, v2 by a revoked key anchored").receipt[
              "signatures"
            ] as Record<string, unknown>[]
          )[1];
          sigs[0] = { ...sigs[0], jws: other?.["jws"] };
        },
      ],
      ["the anchors replaced", (r) => (r["anchors"] = [])],
    ];
    for (const [name, change] of stale) {
      // after the check
      const { receipt, jwks } = await fresh();
      const a = await verifyReceiptAnchors(receipt, jwks, trust(rpc(receipt)));
      expect(a.signatures[0]?.signature, name).toBe("key_revoked_anchored_before");
      change(receipt, jwks);
      const v = await verifyReceiptSignatures(receipt, jwks, { anchors: a });
      expect(v.result, name).not.toBe("key_revoked_anchored_before");
      // during the check, between the reads
      const d = await fresh();
      const f = rpc(d.receipt);
      let done = false;
      const mutating: typeof fetch = (url, init) => {
        if (!done) {
          done = true;
          change(d.receipt, d.jwks);
        }
        return f(url, init);
      };
      const during = await verifyReceiptAnchors(d.receipt, d.jwks, trust(mutating));
      expect(done, `${name}, during: the change ran between the reads`).toBe(true);
      // the result is the one for the inputs at entry: the change is not read
      const u = await fresh();
      const untouched = await verifyReceiptAnchors(u.receipt, u.jwks, trust(rpc(u.receipt)));
      expect(during, `${name}, during: the result itself`).toEqual(untouched);
      // and the verdict on the changed inputs does not take it
      const w = await verifyReceiptSignatures(d.receipt, d.jwks, { anchors: during });
      expect(w.result, `${name}, during`).not.toBe("key_revoked_anchored_before");
    }
    // another issuer at the verdict than at the check
    {
      const { receipt, jwks } = await fresh();
      const v = await check(receipt, jwks, rpc(receipt));
      expect(v.result).toBe("key_revoked_anchored_before");
      const a = await verifyReceiptAnchors(receipt, jwks, trust(rpc(receipt)));
      const w = await verifyReceiptSignatures(receipt, jwks, {
        anchors: a,
        expectedIssuer: "https://other.example",
      });
      expect(w.result).not.toBe("key_revoked_anchored_before");
    }
    // changed while the verdict itself awaits: the verdict reads its copy from entry, so it is
    // the verdict for those inputs, never a mix of before and after
    for (const [name, change] of stale) {
      const { receipt, jwks } = await fresh();
      const a = await verifyReceiptAnchors(receipt, jwks, trust(rpc(receipt)));
      const pending = verifyReceiptSignatures(receipt, jwks, { anchors: a });
      change(receipt, jwks);
      const u = await fresh();
      const untouched = await check(u.receipt, u.jwks, rpc(u.receipt));
      expect(await pending, `${name}, while the verdict awaits`).toEqual(untouched);
    }
    // a getter that answers differently on each read is read once, at entry
    {
      const { receipt, jwks } = await fresh();
      const anchors = receipt["anchors"];
      let reads = 0;
      const flipping = { ...receipt };
      Object.defineProperty(flipping, "anchors", {
        enumerable: true,
        get: () => (reads++ === 0 ? anchors : []),
      });
      const a = await verifyReceiptAnchors(flipping, jwks, trust(rpc(receipt)));
      expect(reads).toBe(1);
      expect(a.signatures[0]?.signature).toBe("key_revoked_anchored_before");
      // the verdict's own copy reads the getter again and sees no anchors: stale, nothing raised
      const v = await verifyReceiptSignatures(flipping, jwks, { anchors: a });
      expect(v.result).not.toBe("key_revoked_anchored_before");
    }
    // a proxy (a framework's reactive object) is read like the plain object (review S2)
    {
      const { receipt, jwks } = await fresh();
      const plain = await check(receipt, jwks, rpc(receipt));
      const p = await fresh();
      const reactive = new Proxy(
        {
          ...p.receipt,
          signatures: new Proxy(p.receipt["signatures"] as object, {}),
          anchors: new Proxy(p.receipt["anchors"] as object, {}),
        },
        {},
      );
      const keys = new Proxy(p.jwks, {});
      expect(await check(reactive, keys, rpc(p.receipt))).toEqual(plain);
    }
    // a value JSON has no form for: inside what a raise rests on, nothing is raised; outside it,
    // nothing changes (review S3); never a throw
    {
      const { receipt, jwks } = await fresh();
      const plain = await check(receipt, jwks, rpc(receipt));
      const outside = { ...receipt, extra: () => 1 };
      expect(await check(outside, jwks, rpc(receipt))).toEqual(plain);
      // a getter that throws loses that member only (Codex 4973961411)
      const throwing = Object.defineProperty({ ...receipt }, "extra", {
        enumerable: true,
        get: () => {
          throw new Error("no");
        },
      });
      expect(await check(throwing, jwks, rpc(receipt))).toEqual(plain);
      const sigs = receipt["signatures"] as Record<string, unknown>[];
      for (const [r, j] of [
        [{ ...receipt, signatures: [{ ...sigs[0], x: () => 1 }] }, jwks],
        [receipt, { ...jwks, extra: 1n }],
        [receipt, { ...jwks, extra: new Date(0) }],
        [{ ...receipt, anchors: [...(receipt["anchors"] as unknown[]), Symbol("s")] }, jwks],
      ] as const) {
        const v = await check(r, j, rpc(receipt));
        expect(v.result).not.toBe("key_revoked_anchored_before");
      }
    }
    // a non-enumerable member is neither read nor bound: both sides see what JSON sees
    // (review C13-1664-1: a hidden `untrusted_from` changed after the check was not caught)
    {
      const { receipt, jwks } = await fresh();
      const key = keyOf(jwks);
      const from = key["untrusted_from"];
      Object.defineProperty(key, "untrusted_from", {
        value: from,
        enumerable: false,
        writable: true,
      });
      const a = await verifyReceiptAnchors(receipt, jwks, trust(rpc(receipt)));
      key["untrusted_from"] = "2026-11-01T00:00:00.000Z";
      const fresher = await verifyReceiptAnchors(receipt, jwks, trust(rpc(receipt)));
      const v = await verifyReceiptSignatures(receipt, jwks, { anchors: a });
      expect([a.signatures[0]?.signature, fresher.signatures[0]?.signature, v.result]).toEqual([
        "key_revoked",
        "key_revoked",
        "key_revoked",
      ]);
      // a hidden `signatures` is no signature for either phase
      const r = await fresh();
      const hidden = Object.defineProperty({ ...r.receipt }, "signatures", {
        value: r.receipt["signatures"],
        enumerable: false,
      });
      const h = await verifyReceiptAnchors(hidden, r.jwks, trust(rpc(r.receipt)));
      expect(h.signatures).toEqual([]);
      expect((await verifyReceiptSignatures(hidden, r.jwks, { anchors: h })).result).toBe(
        "unsigned",
      );
    }
    // inputs that cannot be written raise nothing, and never throw
    {
      const { receipt, jwks } = await fresh();
      (jwks as Record<string, unknown>)["self"] = jwks;
      const a = await verifyReceiptAnchors(receipt, jwks, trust(rpc(receipt)));
      expect(a.signatures[0]?.signature).toBe("key_revoked");
      expect((await verifyReceiptSignatures(receipt, jwks, { anchors: a })).result).not.toBe(
        "key_revoked_anchored_before",
      );
    }
  });

  it("reads its options once, at entry: a change while a read is pending changes nothing (review S1)", async () => {
    const receipt = await anchored(revoked, [0]);
    const rpc = baseRpc((receipt["anchors"] as unknown[])[0], "2026-12-05T00:00:00Z");
    const untouched = await verifyReceiptAnchors(receipt, MAIN, trust(rpc));
    expect(untouched.signatures[0]?.signature).toBe("key_revoked_anchored_before");
    const other = { address: "0x" + "ab".repeat(20), from: "2026-12-01T00:00:00Z" };
    for (const change of ["swap", "replace"] as const) {
      const options = trust(rpc) as {
        chains: Record<string, { rpcUrl: string; addresses: { address: string; from: string }[] }>;
      };
      const chain = Object.keys(options.chains)[0] as string;
      const live = options.chains[chain] as {
        rpcUrl: string;
        addresses: { address: string; from: string }[];
      };
      const urls: string[] = [];
      const changing: typeof fetch = (url, init) => {
        urls.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
        if (change === "swap")
          options.chains[chain] = { rpcUrl: "https://other.example", addresses: [other] };
        else live.addresses.splice(0, live.addresses.length, other);
        return rpc(url, init);
      };
      const a = await verifyReceiptAnchors(receipt, MAIN, { ...options, fetch: changing });
      expect(a, change).toEqual(untouched);
      expect(new Set(urls).size, change).toBe(1);
    }
    let reads = 0;
    const counting = {
      ...trust(rpc),
      get expectedIssuer() {
        reads++;
        return undefined;
      },
    };
    await verifyReceiptAnchors(receipt, MAIN, counting as never);
    expect(reads).toBe(1);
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

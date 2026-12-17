// checkAnchorOnChain (ADR-023 §4.2, §5.1, §9 item 3) against a fake JSON-RPC: the 44-byte Base
// record and the Solana memo from a known batch, and each result, `wrong_sender` for the right
// address outside its window included.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkAnchorOnChain,
  evmAnchorData,
  parseAnchorEntry,
  solanaAnchorMemo,
} from "../src/index.js";

const { cases } = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/receipt-anchors/anchors.json", import.meta.url),
    "utf8",
  ),
) as { cases: { anchor: Record<string, unknown> }[] };
const ANCHOR = (cases[0] as { anchor: Record<string, unknown> }).anchor;
const ENTRY = parseAnchorEntry(ANCHOR);
if (ENTRY === null) throw new Error("the first shared vector is not an anchor entry");
const ROOT = ENTRY.root;

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const ADDR = `0x${"ab".repeat(20)}`;
const SOL_ADDR = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const TX = `0x${"cd".repeat(32)}`;
const SIG = "5".repeat(87);
const BLOCK_HASH = `0x${"ef".repeat(32)}`;
const TIME = 1_797_000_000; // 2026-12-11T…
const TIME_ISO = new Date(TIME * 1000).toISOString();
const FROM = "2026-12-01T00:00:00.000Z";

describe("the anchor record (ADR-023 §5.1)", () => {
  it("is 44 bytes on Base and a fixed memo on Solana", () => {
    const data = evmAnchorData(ENTRY);
    expect(data).toBe(`0x4c524131${(20261216).toString(16).padStart(8, "0")}00000010${ROOT}`);
    expect((data.length - 2) / 2).toBe(44);
    expect(solanaAnchorMemo(ENTRY)).toBe(`LRA1:20261216:16:${ROOT}`);
  });
});

type Handler = (method: string, params: unknown[]) => unknown;
/** A JSON-RPC error member the fake answers with. */
class RpcFail extends Error {
  constructor(readonly code: number) {
    super(String(code));
  }
}
/** A fake JSON-RPC: `handler` answers a result, or throws an `RpcFail` for an error member. */
const fakeFetch =
  (handler: Handler, calls: string[] = []): typeof fetch =>
  (_url, init) => {
    const req = JSON.parse(init?.body as string) as {
      id: number;
      method: string;
      params: unknown[];
    };
    calls.push(req.method);
    try {
      const result = handler(req.method, req.params);
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result })));
    } catch (e) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: (e as RpcFail).code, message: "x" },
          }),
        ),
      );
    }
  };

const base = (over: Partial<Record<string, unknown>> = {}): Handler => {
  const tx = {
    hash: TX,
    from: ADDR,
    to: ADDR,
    value: "0x0",
    input: evmAnchorData(ENTRY),
    blockNumber: "0x64",
    blockHash: BLOCK_HASH,
    ...(over["tx"] as object),
  };
  return (method, params) => {
    if (Object.hasOwn(over, method)) return over[method];
    switch (method) {
      case "eth_chainId":
        return "0x2105";
      case "eth_getTransactionByHash":
        return tx;
      case "eth_getTransactionReceipt":
        return { status: "0x1", transactionHash: TX, blockHash: BLOCK_HASH, blockNumber: "0x64" };
      case "eth_getBlockByNumber":
        return params[0] === "finalized"
          ? { number: "0x70", hash: `0x${"11".repeat(32)}`, timestamp: "0x1" }
          : { number: "0x64", hash: BLOCK_HASH, timestamp: `0x${TIME.toString(16)}` };
      default:
        throw new RpcFail(-32601);
    }
  };
};
const baseEntry = { chain: BASE, tx: TX, status: "anchored", block: "100", block_time: TIME_ISO };
const baseOpts = (handler: Handler, over: object = {}) => ({
  rpcUrl: "https://rpc.example",
  expectedAnchorAddress: ADDR,
  from: FROM,
  fetch: fakeFetch(handler),
  ...over,
});

describe("checkAnchorOnChain on Base", () => {
  it("is anchored for the record, sent by the address to itself, final and successful", async () => {
    expect(await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base()))).toEqual({
      result: "anchored",
      block_time: TIME_ISO,
      block: "100",
    });
    // the address in another case is the same address
    const upper = { expectedAnchorAddress: `0x${"AB".repeat(20)}` };
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), upper))).result).toBe(
      "anchored",
    );
  });

  it.each([
    ["no such transaction", { eth_getTransactionByHash: null }, "not_found"],
    ["not in a block yet", { tx: { blockNumber: null, blockHash: null } }, "not_final"],
    ["no receipt yet", { eth_getTransactionReceipt: null }, "not_final"],
    [
      "above the finalized block",
      { eth_getBlockByNumber: undefined, tx: { blockNumber: "0x71" } },
      "not_final",
    ],
    [
      "another sender",
      { tx: { from: `0x${"aa".repeat(20)}`, to: `0x${"aa".repeat(20)}` } },
      "wrong_sender",
    ],
    ["to another address", { tx: { to: `0x${"aa".repeat(20)}` } }, "wrong_data"],
    ["with value", { tx: { value: "0x1" } }, "wrong_data"],
    ["another root", { tx: { input: `${evmAnchorData(ENTRY).slice(0, -2)}00` } }, "wrong_data"],
    ["another tag", { tx: { input: `0x4c524132${evmAnchorData(ENTRY).slice(10)}` } }, "wrong_data"],
    ["one byte more", { tx: { input: `${evmAnchorData(ENTRY)}00` } }, "wrong_data"],
    [
      "reverted",
      { eth_getTransactionReceipt: { status: "0x0", transactionHash: TX, blockHash: BLOCK_HASH } },
      "failed_tx",
    ],
    ["another chain", { eth_chainId: "0x1" }, "source_error"],
    ["an answer for another transaction", { tx: { hash: `0x${"00".repeat(32)}` } }, "source_error"],
    ["no finalized block", { eth_getBlockByNumber: null }, "source_error"],
  ] as const)("%s → %s", async (_name, over, want) => {
    const o: Record<string, unknown> = { ...over };
    if (o["eth_getBlockByNumber"] === undefined) delete o["eth_getBlockByNumber"];
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(o)))).result).toBe(want);
  });

  it("is wrong_sender for the right address outside its window", async () => {
    for (const w of [
      { from: "2026-12-12T00:00:00.000Z" },
      { from: FROM, until: "2026-12-10T00:00:00.000Z" },
      { from: FROM, until: TIME_ISO },
    ])
      expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), w))).result).toBe(
        "wrong_sender",
      );
    const open = { from: TIME_ISO, until: "2026-12-12T00:00:00.000Z" };
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), open))).result).toBe(
      "anchored",
    );
  });

  it("takes the window as RFC 3339 times with an offset, and refuses other forms", async () => {
    // TIME is 2026-12-11T…; an offset of +02:00 moves the bound two hours back in UTC
    const at = (from: string) => checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), { from }));
    const t = new Date(TIME * 1000);
    const local = (h: number) =>
      `${t.toISOString().slice(0, 11)}${String(t.getUTCHours() + h).padStart(2, "0")}${t.toISOString().slice(13, 19)}.0009999+0${String(h)}:00`;
    expect((await at(local(1))).result).toBe("anchored");
    expect((await at("2026-12-11T23:59:59.999999-01:00")).result).toBe("wrong_sender");
    for (const bad of [
      "2026-12-01",
      "Dec 1 2026",
      "2026-02-30T00:00:00Z",
      "2026-12-01T24:00:00Z",
      "2026-12-01T00:00:60Z",
      "2026-12-01t00:00:00z",
      "1969-12-31T23:59:59Z",
      "2026-12-01T00:00:00+24:00",
    ])
      await expect(at(bad)).rejects.toThrow(TypeError);
  });

  it("reads a block hash only from a string, and a block time only up to year 9999", async () => {
    const asArray = base({
      eth_getTransactionReceipt: { status: "0x1", transactionHash: TX, blockHash: [BLOCK_HASH] },
    });
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(asArray))).result).toBe(
      "not_final",
    );
    const late =
      (ts: number): Handler =>
      (m, p) =>
        m === "eth_getBlockByNumber" && p[0] !== "finalized"
          ? { number: "0x64", hash: BLOCK_HASH, timestamp: `0x${ts.toString(16)}` }
          : base()(m, p);
    const lastSecond = 253_402_300_799;
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(late(lastSecond)))).result).toBe(
      "anchored",
    );
    expect(
      (await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(late(lastSecond + 1)))).result,
    ).toBe("source_error");
  });

  it("is not_final when the block re-read by number is another (a reorg)", async () => {
    const reorg: Handler = (m, p) =>
      m === "eth_getBlockByNumber" && p[0] !== "finalized"
        ? { number: "0x64", hash: `0x${"22".repeat(32)}`, timestamp: "0x1" }
        : base()(m, p);
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(reorg))).result).toBe("not_final");
  });

  it("is source_error for a source that does not answer usably, never a throw", async () => {
    const bad: (typeof fetch)[] = [
      () => Promise.resolve(new Response("x", { status: 500 })),
      () => Promise.resolve(new Response("not json")),
      () =>
        Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: 99, result: "0x2105" }))),
      () => Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1 }))),
      () => Promise.reject(new TypeError("network")),
    ];
    // a valid answer that declares a length over the cap is refused before the body is read
    bad.push(async (url, init) => {
      const res = await fakeFetch(base())(url, init);
      const headers = { "content-length": String(4 * 1024 * 1024 + 1) };
      return new Response(await res.text(), { headers });
    });
    for (const f of bad)
      expect(
        (await checkAnchorOnChain(ANCHOR, baseEntry, { ...baseOpts(base()), fetch: f })).result,
      ).toBe("source_error");
    expect(
      (await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base({ eth_chainId: "0x02105" }))))
        .result,
    ).toBe("source_error");
  });

  it.each([
    ["a receipt of another transaction", { transactionHash: `0x${"01".repeat(32)}` }],
    ["a receipt without a transaction hash", {}],
  ])("is source_error for %s", async (_name, txHash) => {
    const handler = base({
      eth_getTransactionReceipt: {
        status: "0x1",
        blockHash: BLOCK_HASH,
        blockNumber: "0x64",
        ...txHash,
      },
    });
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(handler))).result).toBe(
      "source_error",
    );
  });

  it("reads nothing for a chain entry without a transaction, and refuses an entry out of form", async () => {
    const calls: string[] = [];
    const pending = { chain: BASE, tx: null, status: "pending", block: null, block_time: null };
    const o = { ...baseOpts(base()), fetch: fakeFetch(base(), calls) };
    expect((await checkAnchorOnChain(ANCHOR, pending, o)).result).toBe("not_found");
    expect((await checkAnchorOnChain({ ...ANCHOR, root: "x" }, baseEntry, o)).result).toBe(
      "wrong_data",
    );
    expect((await checkAnchorOnChain(ANCHOR, { ...baseEntry, tx: "x" }, o)).result).toBe(
      "wrong_data",
    );
    expect(calls).toEqual([]);
  });

  it("throws for options out of form, which are the caller's", async () => {
    await expect(
      checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), { from: "x" })),
    ).rejects.toThrow(TypeError);
    await expect(
      checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), { rpcUrl: "file:///x" })),
    ).rejects.toThrow(TypeError);
    // plain http lets anyone on the path answer for the RPC: only a loopback host may use it
    for (const rpcUrl of [
      "http://rpc.example",
      "http://127.0.0.1.example",
      "http://localhost.example:8545",
      "http://10.0.0.1:8545",
      "https://",
      "not a url",
    ])
      await expect(
        checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), { rpcUrl })),
      ).rejects.toThrow(TypeError);
    for (const rpcUrl of [
      "http://127.0.0.1:8545",
      "http://localhost:8545",
      "http://[::1]:8545",
      "HTTPS://rpc.example/v1",
    ])
      expect(
        (await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), { rpcUrl }))).result,
      ).toBe("anchored");
    await expect(
      checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), { expectedAnchorAddress: SOL_ADDR })),
    ).rejects.toThrow(TypeError);
    for (const timeoutMs of [0, -1, Number.NaN, 86_400_001])
      await expect(
        checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base(), { timeoutMs })),
      ).rejects.toThrow(TypeError);
  });
});

const solana = (over: Partial<Record<string, unknown>> = {}): Handler => {
  const message = {
    accountKeys: [{ pubkey: SOL_ADDR, signer: true, writable: true, source: "transaction" }],
    instructions: [
      { programId: "ComputeBudget111111111111111111111111111111", accounts: [], data: "3" },
      {
        program: "spl-memo",
        programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
        parsed: solanaAnchorMemo(ENTRY),
      },
    ],
    ...(over["message"] as object),
  };
  return (method) => {
    if (Object.hasOwn(over, method)) {
      const v = over[method];
      if (v instanceof Error) throw new RpcFail(Number(v.message));
      return v;
    }
    switch (method) {
      case "getGenesisHash":
        return SOLANA_GENESIS;
      case "getTransaction":
        return {
          slot: 300,
          transaction: { signatures: [SIG], message },
          meta: { err: null, ...(over["meta"] as object) },
        };
      case "getBlockTime":
        return TIME;
      default:
        throw new RpcFail(-32601);
    }
  };
};
const solEntry = { chain: SOLANA, tx: SIG, status: "anchored", block: "300", block_time: TIME_ISO };
const solOpts = (handler: Handler, over: object = {}) => ({
  rpcUrl: "https://rpc.example",
  expectedAnchorAddress: SOL_ADDR,
  from: FROM,
  fetch: fakeFetch(handler),
  ...over,
});
const OTHER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

describe("checkAnchorOnChain on Solana", () => {
  it("is anchored for the memo, paid and signed by the address alone, final and successful", async () => {
    expect(await checkAnchorOnChain(ANCHOR, solEntry, solOpts(solana()))).toEqual({
      result: "anchored",
      block_time: TIME_ISO,
      block: "300",
    });
  });

  it.each([
    [
      "no such signature",
      { getTransaction: null, getSignatureStatuses: { value: [null] } },
      "not_found",
    ],
    [
      "confirmed, not finalized",
      {
        getTransaction: null,
        getSignatureStatuses: { value: [{ confirmationStatus: "confirmed" }] },
      },
      "not_final",
    ],
    ["no block time yet", { getBlockTime: null }, "not_final"],
    [
      "another fee payer",
      { message: { accountKeys: [{ pubkey: OTHER, signer: true }] } },
      "wrong_sender",
    ],
    [
      "a second signer",
      {
        message: {
          accountKeys: [
            { pubkey: SOL_ADDR, signer: true },
            { pubkey: OTHER, signer: true },
          ],
        },
      },
      "wrong_data",
    ],
    [
      "another memo",
      {
        message: {
          instructions: [
            {
              programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
              parsed: `LRA1:20261216:32:${ROOT}`,
            },
          ],
        },
      },
      "wrong_data",
    ],
    [
      "memo v1",
      {
        message: {
          instructions: [
            {
              programId: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
              parsed: solanaAnchorMemo(ENTRY),
            },
          ],
        },
      },
      "wrong_data",
    ],
    [
      "a transfer beside the memo",
      {
        message: {
          instructions: [
            {
              programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
              parsed: solanaAnchorMemo(ENTRY),
            },
            { programId: "11111111111111111111111111111111", parsed: {} },
          ],
        },
      },
      "wrong_data",
    ],
    ["a version above 0", { getTransaction: new Error("-32015") }, "wrong_data"],
    ["failed", { meta: { err: { InstructionError: [0, "Custom"] } } }, "failed_tx"],
    [
      "another network",
      { getGenesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" },
      "source_error",
    ],
    [
      "finalized yet not returned",
      {
        getTransaction: null,
        getSignatureStatuses: { value: [{ confirmationStatus: "finalized" }] },
      },
      "source_error",
    ],
    ["another RPC error", { getTransaction: new Error("-32000") }, "source_error"],
  ] as const)("%s → %s", async (_name, over, want) => {
    expect((await checkAnchorOnChain(ANCHOR, solEntry, solOpts(solana(over)))).result).toBe(want);
  });

  it("is wrong_sender for the right address outside its window", async () => {
    const late = { from: "2026-12-12T00:00:00.000Z" };
    expect((await checkAnchorOnChain(ANCHOR, solEntry, solOpts(solana(), late))).result).toBe(
      "wrong_sender",
    );
  });
});

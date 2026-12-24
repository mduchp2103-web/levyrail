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
        return {
          status: "0x1",
          transactionHash: TX,
          blockHash: BLOCK_HASH,
          blockNumber: tx.blockNumber,
        };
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
    ["to null, a contract creation", { tx: { to: null } }, "wrong_data"],
    ["to absent", { tx: { to: undefined } }, "source_error"],
    ["to a number", { tx: { to: 5 } }, "source_error"],
    ["a value past 256 bits", { tx: { value: `0x1${"0".repeat(64)}` } }, "source_error"],
    ["with value", { tx: { value: "0x1" } }, "wrong_data"],
    ["another root", { tx: { input: `${evmAnchorData(ENTRY).slice(0, -2)}00` } }, "wrong_data"],
    ["another tag", { tx: { input: `0x4c524132${evmAnchorData(ENTRY).slice(10)}` } }, "wrong_data"],
    ["one byte more", { tx: { input: `${evmAnchorData(ENTRY)}00` } }, "wrong_data"],
    [
      "reverted",
      {
        eth_getTransactionReceipt: {
          status: "0x0",
          transactionHash: TX,
          blockHash: BLOCK_HASH,
          blockNumber: "0x64",
        },
      },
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

  it("is source_error for a block number past 256 bits, even where every answer agrees", async () => {
    const big = `0x1${"0".repeat(64)}`;
    const inner = base({ tx: { blockNumber: big } });
    const handler: Handler = (method, params) =>
      method === "eth_getBlockByNumber"
        ? params[0] === "finalized"
          ? { number: big, hash: `0x${"11".repeat(32)}`, timestamp: "0x1" }
          : { number: big, hash: BLOCK_HASH, timestamp: `0x${TIME.toString(16)}` }
        : inner(method, params);
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(handler))).result).toBe(
      "source_error",
    );
    // the largest 256-bit number is still a number
    const max = `0x${"f".repeat(64)}`;
    const atMax: Handler = (method, params) =>
      method === "eth_getBlockByNumber"
        ? params[0] === "finalized"
          ? { number: max, hash: `0x${"11".repeat(32)}`, timestamp: "0x1" }
          : { number: max, hash: BLOCK_HASH, timestamp: `0x${TIME.toString(16)}` }
        : base({ tx: { blockNumber: max } })(method, params);
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(atMax))).result).toBe("anchored");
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
    // a block hash out of shape is the source's fault (source_error), never "not final yet"
    const asArray = base({
      eth_getTransactionReceipt: {
        status: "0x1",
        transactionHash: TX,
        blockHash: [BLOCK_HASH],
        blockNumber: "0x64",
      },
    });
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(asArray))).result).toBe(
      "source_error",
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
          version: "legacy",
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

// The self-review of PR 2b (S1): each check below is pinned by a case that fails without it.
type Call = { method: string; params: unknown[] };
const recording =
  (handler: Handler, log: Call[]): Handler =>
  (method, params) => {
    log.push({ method, params });
    return handler(method, params);
  };
const solTx = (patch: (t: Record<string, unknown>) => void): Handler => {
  const t = structuredClone(solana()("getTransaction", []) as Record<string, unknown>);
  patch(t);
  return solana({ getTransaction: t });
};
const msgOf = (t: Record<string, unknown>) =>
  (t["transaction"] as { message: Record<string, unknown> }).message;

describe("checkAnchorOnChain: the calls it makes and the checks they pin", () => {
  it("reads Base at the finalized tag and re-reads the transaction's block by number", async () => {
    const log: Call[] = [];
    expect(
      (await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(recording(base(), log)))).result,
    ).toBe("anchored");
    expect(log).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getTransactionByHash", params: [TX] },
      { method: "eth_getTransactionReceipt", params: [TX] },
      { method: "eth_getBlockByNumber", params: ["finalized", false] },
      { method: "eth_getBlockByNumber", params: ["0x64", false] },
    ]);
  });

  it("reads Solana at finalized commitment, and the statuses with history", async () => {
    const log: Call[] = [];
    expect(
      (await checkAnchorOnChain(ANCHOR, solEntry, solOpts(recording(solana(), log)))).result,
    ).toBe("anchored");
    expect(log).toEqual([
      { method: "getGenesisHash", params: [] },
      {
        method: "getTransaction",
        params: [
          SIG,
          { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 },
        ],
      },
      { method: "getBlockTime", params: [300] },
    ]);
    const missing: Call[] = [];
    const gone = solana({ getTransaction: null, getSignatureStatuses: { value: [null] } });
    expect(
      (await checkAnchorOnChain(ANCHOR, solEntry, solOpts(recording(gone, missing)))).result,
    ).toBe("not_found");
    expect(missing.at(-1)).toEqual({
      method: "getSignatureStatuses",
      params: [[SIG], { searchTransactionHistory: true }],
    });
  });

  it.each([
    [
      "a receipt in another block",
      base({
        eth_getTransactionReceipt: {
          status: "0x1",
          transactionHash: TX,
          blockHash: `0x${"12".repeat(32)}`,
          blockNumber: "0x64",
        },
      }),
      "not_final",
    ],
    [
      "a receipt of another block number",
      base({
        eth_getTransactionReceipt: {
          status: "0x1",
          transactionHash: TX,
          blockHash: BLOCK_HASH,
          blockNumber: "0x65",
        },
      }),
      "source_error",
    ],
    ["a receipt that is a string", base({ eth_getTransactionReceipt: "x" }), "source_error"],
    [
      "a receipt without a status",
      base({
        eth_getTransactionReceipt: {
          transactionHash: TX,
          blockHash: BLOCK_HASH,
          blockNumber: "0x64",
        },
      }),
      "source_error",
    ],
    [
      "a re-read block of another number",
      (m: string, p: unknown[]) =>
        m === "eth_getBlockByNumber" && p[0] !== "finalized"
          ? { number: "0x999", hash: BLOCK_HASH, timestamp: `0x${TIME.toString(16)}` }
          : base()(m, p),
      "source_error",
    ],
    [
      "a re-read block without a hash",
      (m: string, p: unknown[]) =>
        m === "eth_getBlockByNumber" && p[0] !== "finalized"
          ? { number: "0x64", timestamp: `0x${TIME.toString(16)}` }
          : base()(m, p),
      "source_error",
    ],
    ["a sender that is not a string", base({ tx: { from: 1 } }), "source_error"],
    ["a value that is not a quantity", base({ tx: { value: "1" } }), "source_error"],
    ["data that is not hex", base({ tx: { input: "0xzz" } }), "source_error"],
    // the order of ADR-023 §4.2: sender before data before success
    [
      "another sender, other data and reverted",
      base({
        tx: { from: `0x${"aa".repeat(20)}`, to: `0x${"aa".repeat(20)}`, value: "0x1" },
        eth_getTransactionReceipt: {
          status: "0x0",
          transactionHash: TX,
          blockHash: BLOCK_HASH,
          blockNumber: "0x64",
        },
      }),
      "wrong_sender",
    ],
    [
      "other data and reverted",
      base({
        tx: { value: "0x1" },
        eth_getTransactionReceipt: {
          status: "0x0",
          transactionHash: TX,
          blockHash: BLOCK_HASH,
          blockNumber: "0x64",
        },
      }),
      "wrong_data",
    ],
  ] as const)("Base: %s → %s", async (_name, handler, want) => {
    expect((await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(handler))).result).toBe(want);
  });

  it.each([
    [
      "another first signature",
      solTx((t) => {
        (t["transaction"] as { signatures: string[] }).signatures = ["4".repeat(87)];
      }),
      "source_error",
    ],
    [
      "a fee payer that did not sign",
      solTx((t) => {
        msgOf(t)["accountKeys"] = [{ pubkey: SOL_ADDR, signer: false, writable: true }];
      }),
      "wrong_sender",
    ],
    [
      "account keys as plain strings (jsonParsed ignored)",
      solTx((t) => {
        msgOf(t)["accountKeys"] = [SOL_ADDR];
      }),
      "source_error",
    ],
    [
      "instructions that are not a list",
      solTx((t) => {
        msgOf(t)["instructions"] = {};
      }),
      "source_error",
    ],
    [
      "meta without err",
      solTx((t) => {
        t["meta"] = {};
      }),
      "source_error",
    ],
    [
      "a version the call did not ask for",
      solTx((t) => {
        t["version"] = 7;
      }),
      "source_error",
    ],
    [
      "a version 0 transaction with a lookup table",
      solTx((t) => {
        t["version"] = 0;
        msgOf(t)["addressTableLookups"] = [{ accountKey: SOL_ADDR }];
      }),
      "wrong_data",
    ],
    [
      "a version 0 transaction without one",
      solTx((t) => {
        t["version"] = 0;
        msgOf(t)["addressTableLookups"] = [];
      }),
      "anchored",
    ],
    [
      "a memo with account keys",
      solTx((t) => {
        const ins = msgOf(t)["instructions"] as Record<string, unknown>[];
        (ins[1] as Record<string, unknown>)["accounts"] = [SOL_ADDR];
      }),
      "wrong_data",
    ],
    [
      "an inner instruction",
      solTx((t) => {
        (t["meta"] as Record<string, unknown>)["innerInstructions"] = [
          { index: 1, instructions: [] },
        ];
      }),
      "wrong_data",
    ],
    [
      "a status entry that is not an object",
      solana({ getTransaction: null, getSignatureStatuses: { value: ["x"] } }),
      "source_error",
    ],
  ] as const)("Solana: %s → %s", async (_name, handler, want) => {
    expect((await checkAnchorOnChain(ANCHOR, solEntry, solOpts(handler))).result).toBe(want);
  });

  it("Solana: a record after the address's window closed is wrong_sender", async () => {
    const until = { until: new Date((TIME - 1) * 1000).toISOString() };
    expect((await checkAnchorOnChain(ANCHOR, solEntry, solOpts(solana(), until))).result).toBe(
      "wrong_sender",
    );
  });

  it("is source_error for a wrong jsonrpc, a body past 4 MiB in bytes, and a source that never answers", async () => {
    const rewrite =
      (edit: (body: string) => BodyInit): typeof fetch =>
      async (url, init) =>
        new Response(edit(await (await fakeFetch(base())(url, init)).text()));
    const cap = 4 * 1024 * 1024;
    const sources: (typeof fetch)[] = [
      rewrite((b) => b.replace('"jsonrpc":"2.0"', '"jsonrpc":"1.0"')),
      // padding of three-byte characters: fewer than 4 Mi characters, more than 4 MiB
      rewrite((b) => `${b.slice(0, -1)},"pad":"${"€".repeat(cap / 3 + 1)}"}`),
      // a stream with no length
      rewrite(
        (b) =>
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(`${b.slice(0, -1)},"pad":"`));
              c.enqueue(new Uint8Array(cap).fill(0x61));
              c.enqueue(new TextEncoder().encode(`"}`));
              c.close();
            },
          }),
      ),
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    ];
    for (const f of sources)
      expect(
        (
          await checkAnchorOnChain(ANCHOR, baseEntry, {
            ...baseOpts(base()),
            fetch: f,
            timeoutMs: 50,
          })
        ).result,
      ).toBe("source_error");
  });

  it("is source_error for an answer whose id is not the call's, though its result is the right one", async () => {
    // Each method gets its own correct result; only the id is the next one (C13 N1, #1565).
    const wrongId: typeof fetch = async (url, init) => {
      const answer = JSON.parse(await (await fakeFetch(base())(url, init)).text()) as {
        id: number;
      };
      return new Response(JSON.stringify({ ...answer, id: answer.id + 1 }));
    };
    expect(
      (await checkAnchorOnChain(ANCHOR, baseEntry, { ...baseOpts(base()), fetch: wrongId })).result,
    ).toBe("source_error");
  });

  it("throws for a timeout or fetch out of form before reading the entry", async () => {
    const pending = { chain: BASE, tx: null, status: "pending", block: null, block_time: null };
    for (const over of [
      { timeoutMs: 1.5 },
      { timeoutMs: Number.POSITIVE_INFINITY },
      { timeoutMs: "x" },
      { fetch: "x" },
    ])
      await expect(
        checkAnchorOnChain(ANCHOR, pending, baseOpts(base(), over) as never),
      ).rejects.toThrow(TypeError);
  });

  it("refuses to write a Base record for a tree size past 32 bits", () => {
    expect(() => evmAnchorData({ ...ENTRY, tree_size: 2 ** 32 })).toThrow(RangeError);
  });
});

// ADR-035 §5: the record may be followed by exactly one ERC-8021 suffix that ends the data. The
// cases are shared with the Python SDK (tests/contract/vectors/anchor-suffix.json).
const suffixVectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/vectors/anchor-suffix.json", import.meta.url),
    "utf8",
  ),
) as { cases: { name: string; tail: string; result: string }[] };

describe("checkAnchorOnChain on Base, what may follow the record (ADR-035 §5)", () => {
  it("has the shared cases, accepted and refused", () => {
    const results = new Set(suffixVectors.cases.map((c) => c.result));
    expect(results).toEqual(new Set(["anchored", "wrong_data"]));
  });

  it.each(suffixVectors.cases.map((c) => [c.name, c.tail, c.result] as const))(
    "%s → %s",
    async (_name, tail, want) => {
      const input = `${evmAnchorData(ENTRY)}${tail}`;
      expect(
        (await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base({ tx: { input } })))).result,
      ).toBe(want);
    },
  );

  it("never accepts a suffix in place of the record, or a record that differs", async () => {
    const valid = suffixVectors.cases.find((c) => c.name === "one suffix with the app code");
    if (valid === undefined) throw new Error("the shared vector is missing");
    const otherRoot = `${evmAnchorData(ENTRY).slice(0, -2)}00${valid.tail}`;
    for (const input of [`0x${valid.tail}`, otherRoot])
      expect(
        (await checkAnchorOnChain(ANCHOR, baseEntry, baseOpts(base({ tx: { input } })))).result,
      ).toBe("wrong_data");
  });
});

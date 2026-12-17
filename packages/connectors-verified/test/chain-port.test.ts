// The `chain_read` port's pure part (ADR-019 §2.6, §2.7; ADR-019a §3.2, §3a.3, §3a.8, §4(c)): the
// method list per family with the exact parameters, and the sources loaded from the worker's
// environment, independent and with every URL redacted.
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  CHAIN_METHODS,
  CHAIN_SOURCE_VARIABLES,
  type ChainCall,
  type ChainReadAnswer,
  SecretUrl,
  callAllowed,
  checkedCall,
  isConfiguredSource,
  loadChainSources,
  rpcCodeOf,
} from "../src/chain/port.js";

const HASH = `0x${"ab".repeat(32)}`;
const SIG = "5".repeat(87) + "1";
const SOL_CONFIG = {
  commitment: "finalized",
  encoding: "jsonParsed",
  maxSupportedTransactionVersion: 0,
};
const call = (method: string, ...params: unknown[]): ChainCall => ({ method, params });

describe("the method lists", () => {
  it("are fixed: four read methods on Base, five on Solana, nothing that writes", () => {
    expect(CHAIN_METHODS).toEqual({
      evm: [
        "eth_chainId",
        "eth_getTransactionReceipt",
        "eth_getBlockByNumber",
        "eth_getTransactionByHash",
      ],
      solana: [
        "getTransaction",
        "getGenesisHash",
        "getSignatureStatuses",
        "getBlockHeight",
        "getEpochInfo",
      ],
    });
  });

  it("allow each listed method with exactly the parameters the check uses", () => {
    for (const c of [
      call("eth_chainId"),
      call("eth_getTransactionReceipt", HASH),
      call("eth_getTransactionByHash", HASH),
      call("eth_getBlockByNumber", "finalized", false),
      call("eth_getBlockByNumber", "0x16e3600", false),
      call("eth_getBlockByNumber", "0x0", false),
    ])
      expect(callAllowed("evm", c), c.method).toBe(true);
    for (const encoding of ["json", "jsonParsed"])
      expect(callAllowed("solana", call("getTransaction", SIG, { ...SOL_CONFIG, encoding }))).toBe(
        true,
      );
    expect(callAllowed("solana", call("getGenesisHash"))).toBe(true);
  });

  it("refuse every other method, and each family's methods on the other family", () => {
    for (const method of [
      "eth_sendRawTransaction",
      "eth_sendTransaction",
      "eth_sign",
      "eth_call",
      "eth_getLogs",
      "eth_estimateGas",
      "debug_traceTransaction",
      "getTransaction",
      "",
      "__proto__",
    ])
      expect(callAllowed("evm", call(method)), method).toBe(false);
    for (const method of [
      "sendTransaction",
      "requestAirdrop",
      "simulateTransaction",
      "getAccountInfo",
      "getSignaturesForAddress",
      "eth_chainId",
    ])
      expect(callAllowed("solana", call(method)), method).toBe(false);
  });

  it("refuse a listed method with other parameters", () => {
    for (const c of [
      call("eth_chainId", 1),
      call("eth_getTransactionReceipt"),
      call("eth_getTransactionReceipt", HASH.toUpperCase().replace("0X", "0x")),
      call("eth_getTransactionReceipt", HASH, HASH),
      call("eth_getBlockByNumber", "finalized", true),
      call("eth_getBlockByNumber", "finalized"),
      call("eth_getBlockByNumber", "latest", false),
      call("eth_getBlockByNumber", "0x01", false),
      call("eth_getBlockByNumber", "24000000", false),
      call("eth_getBlockByNumber", `0x${"f".repeat(17)}`, false),
      { method: "eth_chainId", params: "x" as unknown as unknown[] },
    ])
      expect(callAllowed("evm", c), JSON.stringify(c)).toBe(false);
    for (const config of [
      { ...SOL_CONFIG, commitment: "confirmed" },
      { ...SOL_CONFIG, encoding: "base64" },
      { ...SOL_CONFIG, maxSupportedTransactionVersion: 1 },
      { commitment: "finalized", encoding: "json" },
      { ...SOL_CONFIG, extra: 1 },
      null,
      [SOL_CONFIG],
    ])
      expect(
        callAllowed("solana", call("getTransaction", SIG, config)),
        JSON.stringify(config),
      ).toBe(false);
    expect(callAllowed("solana", call("getTransaction", "0x12", SOL_CONFIG))).toBe(false);
    expect(callAllowed("solana", call("getTransaction", SIG))).toBe(false);
    expect(callAllowed("solana", call("getGenesisHash", "x"))).toBe(false);
  });
});

describe("the sources", () => {
  const KEY = "k3y-s3cr3t-in-the-path";
  const env = {
    LEVYRAIL_CHAIN_RPC_BASE_1: `alchemy|https://base.example-a.com/v2/${KEY}`,
    LEVYRAIL_CHAIN_RPC_BASE_2: `quicknode|https://base.example-b.com/${KEY}/`,
    LEVYRAIL_CHAIN_RPC_SOLANA_1: `helius|https://sol.example-c.com/?api-key=${KEY}`,
  };

  it("loads two per network from the worker's variables, each in its family", () => {
    const { sources, notes } = loadChainSources(env);
    expect(notes).toEqual([]);
    expect(sources["eip155:8453"]?.map((s) => [s.label, s.family])).toEqual([
      ["alchemy", "evm"],
      ["quicknode", "evm"],
    ]);
    expect(sources["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]?.map((s) => s.label)).toEqual([
      "helius",
    ]);
    expect(sources["eip155:84532"]).toEqual([]);
    expect(sources["eip155:8453"]?.[0]?.url.reveal()).toBe(`https://base.example-a.com/v2/${KEY}`);
    expect(Object.keys(CHAIN_SOURCE_VARIABLES)).toHaveLength(4);
  });

  it("never shows a URL: string, JSON, inspect, an error, or a note", () => {
    const bad = {
      ...env,
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1: `x|http://plain.example.com/${KEY}`,
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: `y|not a url ${KEY}`,
      LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1: `https://no-label.example.com/${KEY}`,
    };
    const loaded = loadChainSources(bad);
    const shown = [
      JSON.stringify(loaded),
      inspect(loaded, { depth: 10 }),
      String(loaded.sources["eip155:8453"]?.[0]?.url),
      String(new Error(`read failed for ${String(loaded.sources["eip155:8453"]?.[0]?.url)}`)),
    ];
    for (const s of shown) {
      expect(s).not.toContain(KEY);
      expect(s).not.toMatch(/https?:\/\//);
    }
    expect(JSON.stringify(new SecretUrl("https://a.example.com/x"))).toBe('"[redacted]"');
  });

  it("refuses http, a malformed value, and a second source with the same label or host", () => {
    const { sources, notes } = loadChainSources({
      LEVYRAIL_CHAIN_RPC_BASE_1: "a|https://one.example.com/1",
      LEVYRAIL_CHAIN_RPC_BASE_2: "a|https://two.example.com/2",
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1: "a|https://same.example.com/1",
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: "b|https://same.example.com/2",
      LEVYRAIL_CHAIN_RPC_SOLANA_1: "s|http://sol.example.com/",
      LEVYRAIL_CHAIN_RPC_SOLANA_2: "Bad Label|https://sol2.example.com/",
      LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1: "d|::::",
      LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_2: "",
    });
    expect(sources["eip155:8453"]?.map((s) => s.label)).toEqual(["a"]);
    expect(sources["eip155:84532"]?.map((s) => s.label)).toEqual(["a"]);
    expect(sources["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]).toEqual([]);
    expect(sources["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]).toEqual([]);
    expect(notes).toEqual([
      { variable: "LEVYRAIL_CHAIN_RPC_BASE_2", label: "a", problem: "same_label" },
      { variable: "LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2", label: "b", problem: "same_host" },
      { variable: "LEVYRAIL_CHAIN_RPC_SOLANA_1", label: "s", problem: "not_https" },
      { variable: "LEVYRAIL_CHAIN_RPC_SOLANA_2", label: null, problem: "malformed" },
      { variable: "LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1", label: "d", problem: "malformed" },
    ]);
  });

  it("reads nothing else from the environment and never throws", () => {
    const { sources, notes } = loadChainSources({
      LEVYRAIL_CHAIN_RPC_ETHEREUM_1: "e|https://eth.example.com/",
      RPC_URL: "r|https://r.example.com/",
    });
    expect(Object.values(sources).flat()).toEqual([]);
    expect(notes).toEqual([]);
    expect(() => loadChainSources({ LEVYRAIL_CHAIN_RPC_BASE_1: "|" })).not.toThrow();
  });
});

describe("the review of the port (red before, green after)", () => {
  const SOL = {
    commitment: "finalized",
    encoding: "jsonParsed",
    maxSupportedTransactionVersion: 0,
  };

  it("sends only the call it rebuilt from what it checked (S1)", () => {
    const inherited = Object.assign(Object.create(SOL) as object, {
      minContextSlot: 1,
      encoding2: "x",
      rewards: true,
    });
    class Odd {
      commitment = "finalized";
      encoding = "json";
      maxSupportedTransactionVersion = 0;
      toJSON() {
        return { commitment: "processed" };
      }
    }
    for (const config of [inherited, new Odd()])
      expect(checkedCall("solana", call("getTransaction", SIG, config))).toBeNull();
    // a getter is read once: what is sent is the value that was checked
    let reads = 0;
    const flip = {
      commitment: "finalized",
      get encoding() {
        reads++;
        return reads === 1 ? "json" : "base64";
      },
      maxSupportedTransactionVersion: 0,
    };
    const sent = checkedCall("solana", call("getTransaction", SIG, flip));
    expect(JSON.parse(JSON.stringify(sent))).toEqual({
      method: "getTransaction",
      params: [
        SIG,
        { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 },
      ],
    });
    let m = 0;
    const sly = {
      get method() {
        m++;
        return m === 1 ? "eth_chainId" : "eth_sendRawTransaction";
      },
      params: [],
    };
    expect(JSON.parse(JSON.stringify(checkedCall("evm", sly)))).toEqual({
      method: "eth_chainId",
      params: [],
    });
    const arr: unknown[] = [];
    (arr as unknown as { toJSON: () => unknown }).toJSON = () => ["0xdead"];
    expect(JSON.stringify(checkedCall("evm", { method: "eth_chainId", params: arr }))).toBe(
      '{"method":"eth_chainId","params":[]}',
    );
    expect(Object.isFrozen(checkedCall("evm", call("eth_chainId")))).toBe(true);
  });

  it("refuses an unknown family (S2)", () => {
    for (const family of [undefined, "solana ", "cosmos", ""])
      expect(callAllowed(family as unknown as "evm", call("getGenesisHash")), String(family)).toBe(
        false,
      );
  });

  it("takes a trailing dot as the same host, and refuses credentials or a fragment (S3, S4)", () => {
    const { sources, notes } = loadChainSources({
      LEVYRAIL_CHAIN_RPC_BASE_1: "a|https://rpc.example.com/k",
      LEVYRAIL_CHAIN_RPC_BASE_2: "b|https://rpc.example.com./k",
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1: "c|https://user:pass@rpc.example.com/k",
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: "d|https://rpc.example.com@evil.example/k",
      LEVYRAIL_CHAIN_RPC_SOLANA_1: "e|https://x.example/k#frag",
    });
    expect(sources["eip155:8453"]?.map((s) => s.label)).toEqual(["a"]);
    expect(
      Object.values(sources)
        .flat()
        .map((s) => s.label),
    ).toEqual(["a"]);
    expect(notes.map((n) => [n.label, n.problem])).toEqual([
      ["b", "same_host"],
      ["c", "malformed"],
      ["d", "malformed"],
      ["e", "malformed"],
    ]);
  });

  it("has no inherited network, is frozen, and marks only the sources it made (N1, N2)", () => {
    const loaded = loadChainSources({ LEVYRAIL_CHAIN_RPC_BASE_1: "a|https://a.example.com/" });
    expect(loaded.sources["constructor"]).toBeUndefined();
    expect(Object.isFrozen(loaded.sources)).toBe(true);
    const made = loaded.sources["eip155:8453"]?.[0];
    if (made === undefined) throw new Error("fixture");
    expect(isConfiguredSource(made)).toBe(true);
    expect(isConfiguredSource({ ...made })).toBe(false);
  });

  it("takes a Solana signature only as 64 bytes, as the transaction id (N3)", () => {
    expect(callAllowed("solana", call("getTransaction", "z".repeat(88), SOL))).toBe(false);
    expect(callAllowed("solana", call("getTransaction", "1".repeat(63), SOL))).toBe(false);
  });

  it("allows exactly the listed methods, no more (N4)", () => {
    const sample: Record<string, unknown[]> = {
      eth_chainId: [],
      eth_getTransactionReceipt: [HASH],
      eth_getTransactionByHash: [HASH],
      eth_getBlockByNumber: ["finalized", false],
      getTransaction: [SIG, SOL],
      getGenesisHash: [],
    };
    for (const family of ["evm", "solana"] as const) {
      const listed: readonly string[] = CHAIN_METHODS[family];
      for (const [method, params] of Object.entries(sample))
        expect(callAllowed(family, { method, params }), `${family} ${method}`).toBe(
          listed.includes(method),
        );
    }
  });

  it("shows no URL by any copy of a source (N5)", () => {
    const loaded = loadChainSources({ LEVYRAIL_CHAIN_RPC_BASE_1: "a|https://a.example.com/KEY" });
    const s = loaded.sources["eip155:8453"]?.[0];
    if (s === undefined) throw new Error("fixture");
    for (const shown of [
      // eslint-disable-next-line @typescript-eslint/no-misused-spread -- the copy is the test
      JSON.stringify(structuredClone({ ...s, url: { ...s.url } })),
      JSON.stringify(Object.entries(s.url)),
      inspect(s, { customInspect: false, depth: 5 }),
      inspect({ ...s }),
    ])
      expect(shown).not.toContain("KEY");
    // several bars, or spaces around the label, are refused
    const { notes } = loadChainSources({
      LEVYRAIL_CHAIN_RPC_BASE_1: "a|b|https://a.example.com/",
      LEVYRAIL_CHAIN_RPC_BASE_2: " a|https://b.example.com/",
    });
    expect(notes.map((n) => n.problem)).toEqual(["malformed", "malformed"]);
  });
});

describe("the JSON-RPC error code of an answer (C4 7753774526)", () => {
  it("is carried with `unusable` only, as an integer within ±2^31", () => {
    const unusable = (rpc_code: unknown) =>
      ({ result: "unavailable", code: "unusable", rpc_code }) as ChainReadAnswer;
    expect(rpcCodeOf(unusable(-32015))).toBe(-32015);
    expect(rpcCodeOf(unusable(0))).toBe(0);
    expect(rpcCodeOf(unusable(2 ** 31))).toBe(2 ** 31);
    expect(rpcCodeOf(unusable(-(2 ** 31)))).toBe(-(2 ** 31));
    expect(rpcCodeOf({ result: "unavailable", code: "unusable" })).toBeNull();
    for (const bad of [-32015.5, "-32015", 2 ** 31 + 1, Number.NaN, Infinity, null, { code: 1 }])
      expect(rpcCodeOf(unusable(bad)), inspect(bad)).toBeNull();
    // another kind of answer carries none, whatever it holds
    const other = (code: "refused" | "unreachable") =>
      ({ result: "unavailable", code, rpc_code: -32015 }) as ChainReadAnswer;
    expect(rpcCodeOf(other("refused"))).toBeNull();
    expect(rpcCodeOf(other("unreachable"))).toBeNull();
    expect(rpcCodeOf({ result: "ok", value: { code: -32015 } })).toBeNull();
  });
});

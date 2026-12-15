// The `chain_read` port's pure part (ADR-019 §2.6, §2.7; ADR-019a §3.2, §3a.3, §3a.8, §4(c)): the
// method list per family with the exact parameters, and the sources loaded from the worker's
// environment, independent and with every URL redacted.
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  CHAIN_METHODS,
  CHAIN_SOURCE_VARIABLES,
  type ChainCall,
  SecretUrl,
  callAllowed,
  loadChainSources,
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
  it("are fixed: four read methods on Base, two on Solana, nothing that writes", () => {
    expect(CHAIN_METHODS).toEqual({
      evm: [
        "eth_chainId",
        "eth_getTransactionReceipt",
        "eth_getBlockByNumber",
        "eth_getTransactionByHash",
      ],
      solana: ["getTransaction", "getGenesisHash"],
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

// The anchoring set-up from the environment (ADR-023 §5.1, §5.3 items 5–6, §5.4): what turns it
// off, what turns one chain off, and that no note ever holds a key, an address or a URL.
import { baseAnchorAddress, solanaAnchorAddress } from "@levyrail/connectors-verified/chain";
import { describe, expect, it } from "vitest";
import { anchorSetup } from "../src/anchor-config.js";
import { anchorLoopSettings } from "../src/main.js";

const BASE_KEY = "0a".repeat(32);
const SOL_KEY = "03".repeat(32);
const KEY_IN_URL = "s3cr3t-path-key";
const STAGING = {
  LEVYRAIL_ENV: "staging",
  LEVYRAIL_ANCHOR_CHAINS: "eip155:84532,solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  LEVYRAIL_ANCHOR_KEY_BASE: BASE_KEY,
  LEVYRAIL_ANCHOR_KEY_SOLANA: SOL_KEY,
  LEVYRAIL_ANCHOR_MIN_BALANCE_BASE: "1000000000000000",
  LEVYRAIL_ANCHOR_MIN_BALANCE_SOLANA: "0",
  LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE: "1000000000",
  LEVYRAIL_ANCHOR_CU_PRICE_SOLANA: "5000",
  LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA: "1000",
  LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1: `a|https://a.test/${KEY_IN_URL}`,
  LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: `b|https://b.test/${KEY_IN_URL}`,
  LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1: `c|https://c.test/${KEY_IN_URL}`,
  LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_2: `d|https://d.test/${KEY_IN_URL}`,
  LEVYRAIL_ANCHOR_ADDRESSES: JSON.stringify([["eip155:84532", baseAnchorAddress(Uint8Array.from(Buffer.from(BASE_KEY, "hex")))], ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", solanaAnchorAddress(Uint8Array.from(Buffer.from(SOL_KEY, "hex")))]].map(([chain, address]) => ({ chain, address, from: "2026-01-01T00:00:00Z", until: null }))), // prettier-ignore
};
const PRODUCTION = {
  ...STAGING,
  LEVYRAIL_ENV: "production",
  LEVYRAIL_ANCHOR_CHAINS: "eip155:8453,solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  LEVYRAIL_CHAIN_RPC_BASE_1: `a|https://a.test/${KEY_IN_URL}`,
  LEVYRAIL_CHAIN_RPC_BASE_2: `b|https://b.test/${KEY_IN_URL}`,
  LEVYRAIL_CHAIN_RPC_SOLANA_1: `c|https://c.test/${KEY_IN_URL}`,
  LEVYRAIL_CHAIN_RPC_SOLANA_2: `d|https://d.test/${KEY_IN_URL}`,
  LEVYRAIL_ANCHOR_ADDRESSES: JSON.stringify([["eip155:8453", baseAnchorAddress(Uint8Array.from(Buffer.from(BASE_KEY, "hex")))], ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", solanaAnchorAddress(Uint8Array.from(Buffer.from(SOL_KEY, "hex")))]].map(([chain, address]) => ({ chain, address, from: "2026-01-01T00:00:00Z", until: null }))), // prettier-ignore
};
const notesHoldNoSecret = (notes: readonly string[]) => {
  const all = notes.join("\n");
  for (const secret of [
    BASE_KEY,
    SOL_KEY,
    KEY_IN_URL,
    "https://",
    baseAnchorAddress(Uint8Array.from(Buffer.from(BASE_KEY, "hex"))),
  ])
    // prettier-ignore
    expect(all).not.toContain(secret);
};

describe("anchorSetup", () => {
  it("staging: both test networks on, each with its key's address", () => {
    const s = anchorSetup(STAGING);
    expect(s.chains).toEqual(["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]);
    expect(s.senders.get("eip155:84532")?.address).toBe(baseAnchorAddress(Uint8Array.from(Buffer.from(BASE_KEY, "hex")))); // prettier-ignore
    expect(s.senders.get("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1")?.address).toBe(solanaAnchorAddress(Uint8Array.from(Buffer.from(SOL_KEY, "hex")))); // prettier-ignore
    expect(s.senders.get("eip155:84532")?.minBalance).toBe(10n ** 15n);
    expect([...s.readers.keys()]).toEqual(s.chains);
    expect(s.notes).toEqual(["anchor_chain_on chain=eip155:84532", "anchor_chain_on chain=solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]); // prettier-ignore
    notesHoldNoSecret(s.notes);
  });

  it("production: the mainnets only; a test network there, or a mainnet elsewhere, turns anchoring off", () => {
    expect(anchorSetup(PRODUCTION).senders.size).toBe(2);
    const mixed = anchorSetup({
      ...PRODUCTION,
      LEVYRAIL_ANCHOR_CHAINS: "eip155:8453,eip155:84532",
    });
    expect([mixed.chains, mixed.notes]).toEqual([[], ["anchor_off reason=test_network_in_production"]]); // prettier-ignore
    for (const env of ["staging", "development"]) {
      const s = anchorSetup({ ...PRODUCTION, LEVYRAIL_ENV: env });
      expect([s.chains, s.notes]).toEqual([[], ["anchor_off reason=mainnet_outside_production"]]);
    }
  });

  it("no chains, an unknown LEVYRAIL_ENV, an unknown or repeated chain: off, with the reason", () => {
    const reason = (env: Record<string, string | undefined>) => anchorSetup(env).notes;
    expect(reason({ ...STAGING, LEVYRAIL_ANCHOR_CHAINS: undefined })).toEqual(["anchor_off reason=no_chains"]); // prettier-ignore
    expect(reason({ ...STAGING, LEVYRAIL_ANCHOR_CHAINS: " " })).toEqual(["anchor_off reason=no_chains"]); // prettier-ignore
    for (const e of [undefined, "Production", "prod", "test"])
      expect(reason({ ...STAGING, LEVYRAIL_ENV: e })).toEqual(["anchor_off reason=levyrail_env"]);
    for (const c of ["eip155:1", "eip155:84532,eip155:84532", "eip155:84532,", "EIP155:84532"])
      expect(reason({ ...STAGING, LEVYRAIL_ANCHOR_CHAINS: c })).toEqual(["anchor_off reason=chains_malformed"]); // prettier-ignore
  });

  it("a missing or malformed setting turns off that chain only, with the variable's name", () => {
    const base = "eip155:84532";
    const sol = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
    const cases: [Record<string, string | undefined>, string, string][] = [
      [{ LEVYRAIL_ANCHOR_KEY_BASE: undefined }, base, "key_base"],
      [{ LEVYRAIL_ANCHOR_KEY_BASE: `0x${BASE_KEY}` }, base, "key_base"],
      [{ LEVYRAIL_ANCHOR_KEY_BASE: BASE_KEY.toUpperCase() }, base, "key_base"],
      [{ LEVYRAIL_ANCHOR_KEY_BASE: "00".repeat(32) }, base, "key_base"], // zero is not a key
      [{ LEVYRAIL_ANCHOR_KEY_BASE: "ff".repeat(32) }, base, "key_base"], // above the curve order
      [{ LEVYRAIL_ANCHOR_MIN_BALANCE_BASE: "-1" }, base, "min_balance_base"],
      [{ LEVYRAIL_ANCHOR_MIN_BALANCE_BASE: "1".repeat(31) }, base, "min_balance_base"],
      [{ LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE: "0" }, base, "max_fee_per_gas_base"],
      [{ LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE: "1e9" }, base, "max_fee_per_gas_base"],
      [{ LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: undefined }, base, "two_sources_needed"],
      [{ LEVYRAIL_ANCHOR_KEY_SOLANA: "03".repeat(31) }, sol, "key_solana"],
      [{ LEVYRAIL_ANCHOR_MIN_BALANCE_SOLANA: "" }, sol, "min_balance_solana"],
      [{ LEVYRAIL_ANCHOR_CU_PRICE_SOLANA: "0" }, sol, "cu_price_solana"],
      [{ LEVYRAIL_ANCHOR_CU_PRICE_SOLANA: "1000001" }, sol, "cu_price_solana"],
      [{ LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA: "100001" }, sol, "cu_limit_solana"],
      [{ LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA: undefined }, sol, "cu_limit_solana"],
      [{ LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1: "d|https://d.test/x" }, sol, "two_sources_needed"], // same label
    ];
    for (const [patch, chain, reason] of cases) {
      const s = anchorSetup({ ...STAGING, ...patch });
      const other = chain === base ? sol : base;
      expect([JSON.stringify(patch), s.chains, s.senders.has(chain), s.readers.has(chain), s.senders.has(other)]).toEqual([JSON.stringify(patch), [base, sol], false, false, true]); // prettier-ignore
      expect(s.notes).toContain(`anchor_chain_off chain=${chain} reason=${reason}`);
      notesHoldNoSecret(s.notes);
    }
  });

  it("one source short: that chain is off, and the refused variable is named with its label and problem, never its URL", () => {
    const s = anchorSetup({ ...STAGING, LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: `b|https://a.test/${KEY_IN_URL}` }); // prettier-ignore
    expect([...s.senders.keys()]).toEqual(["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]);
    expect(s.notes).toEqual([
      "anchor_source_refused chain=eip155:84532 variable=LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2 label=b problem=same_host",
      "anchor_chain_off chain=eip155:84532 reason=two_sources_needed",
      "anchor_chain_on chain=solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    ]);
    notesHoldNoSecret(s.notes);
  });

  it("the bounds themselves are accepted: a floor of 0, a fee cap of 1, the largest compute settings", () => {
    const s = anchorSetup({ ...STAGING, LEVYRAIL_ANCHOR_MIN_BALANCE_BASE: "0", LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE: "1", LEVYRAIL_ANCHOR_CU_PRICE_SOLANA: "1000000", LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA: "100000" }); // prettier-ignore
    expect(s.senders.size).toBe(2);
  });
});

describe("anchorLoopSettings", () => {
  it("logs the notes at start; no anchor pass while anchoring is off, one when a chain is configured", () => {
    const lines: string[] = [];
    expect(anchorLoopSettings({ LEVYRAIL_ENV: "staging" }, (l) => lines.push(l))).toEqual({});
    expect(lines).toEqual(["anchor_off reason=no_chains"]);
    lines.length = 0;
    const on = anchorLoopSettings({ ...STAGING, LEVYRAIL_ANCHOR_KEY_BASE: undefined }, (l) => lines.push(l)); // prettier-ignore
    expect(on.anchor?.everyMs).toBe(30_000);
    expect(lines).toEqual(["anchor_chain_off chain=eip155:84532 reason=key_base", "anchor_chain_on chain=solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]); // prettier-ignore
  });
});

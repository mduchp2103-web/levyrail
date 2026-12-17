// #1628 (C4's condition 2 for ADR-023 PR 5b): the worker anchors on a chain only from that
// chain's open entry of the published list `LEVYRAIL_ANCHOR_ADDRESSES`. An address that differs,
// a window that has not started, a chain missing from the list: that chain is off. An unset or
// refused list: anchoring is off. A note names the chain and the reason, never an address.
import { baseAnchorAddress, solanaAnchorAddress } from "@levyrail/connectors-verified/chain";
import { describe, expect, it } from "vitest";
import { anchorSetup } from "../src/anchor-config.js";

const BASE_KEY = "0a".repeat(32);
const SOL_KEY = "03".repeat(32);
const BASE_ADDRESS = baseAnchorAddress(Uint8Array.from(Buffer.from(BASE_KEY, "hex")));
const SOL_ADDRESS = solanaAnchorAddress(Uint8Array.from(Buffer.from(SOL_KEY, "hex")));
const OTHER_BASE = `0x${"11".repeat(20)}`;
const OTHER_SOL = solanaAnchorAddress(Uint8Array.from(Buffer.from("07".repeat(32), "hex")));
const BASE_T = "eip155:84532";
const SOL_T = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const NOW = Date.parse("2026-12-20T00:00:00Z");

type Entry = { chain: string; address: string; from: string; until: string | null };
const open = (chain: string, address: string, from = "2026-12-01T00:00:00Z"): Entry => ({
  chain,
  address,
  from,
  until: null,
});
const PUBLISHED: Entry[] = [open(BASE_T, BASE_ADDRESS), open(SOL_T, SOL_ADDRESS)];

const STAGING = {
  LEVYRAIL_ENV: "staging",
  LEVYRAIL_ANCHOR_CHAINS: `${BASE_T},${SOL_T}`,
  LEVYRAIL_ANCHOR_KEY_BASE: BASE_KEY,
  LEVYRAIL_ANCHOR_KEY_SOLANA: SOL_KEY,
  LEVYRAIL_ANCHOR_MIN_BALANCE_BASE: "0",
  LEVYRAIL_ANCHOR_MIN_BALANCE_SOLANA: "0",
  LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE: "1000000000",
  LEVYRAIL_ANCHOR_CU_PRICE_SOLANA: "5000",
  LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA: "1000",
  LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1: "a|https://a.test/k",
  LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: "b|https://b.test/k",
  LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1: "c|https://c.test/k",
  LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_2: "d|https://d.test/k",
};
const setup = (list: string | undefined) =>
  anchorSetup({ ...STAGING, LEVYRAIL_ANCHOR_ADDRESSES: list }, {}, NOW);
const withList = (entries: unknown[]) => setup(JSON.stringify(entries));
const noAddress = (notes: readonly string[]) => {
  const all = notes.join("\n");
  for (const a of [BASE_ADDRESS, SOL_ADDRESS, OTHER_BASE, OTHER_SOL]) expect(all).not.toContain(a);
};

describe("anchorSetup and the published anchor addresses (#1628)", () => {
  it("each key's address is its chain's open entry: both chains on", () => {
    const s = withList(PUBLISHED);
    expect([...s.senders.keys()]).toEqual([BASE_T, SOL_T]);
    expect(s.notes).toEqual([`anchor_chain_on chain=${BASE_T}`, `anchor_chain_on chain=${SOL_T}`]);
  });

  it("an open entry with another address: that chain is off, the note names the chain only", () => {
    for (const [list, off, on] of [
      [[open(BASE_T, OTHER_BASE), open(SOL_T, SOL_ADDRESS)], BASE_T, SOL_T],
      [[open(BASE_T, BASE_ADDRESS), open(SOL_T, OTHER_SOL)], SOL_T, BASE_T],
    ] as const) {
      const s = withList([...list]);
      expect([...s.senders.keys()]).toEqual([on]);
      expect([...s.readers.keys()]).toEqual([on]);
      expect(s.notes).toContain(`anchor_chain_off chain=${off} reason=address_not_published`);
      noAddress(s.notes);
    }
  });

  it("a closed entry with an open one: only the open entry counts", () => {
    const closed = (address: string): Entry => ({
      chain: BASE_T,
      address,
      from: "2026-10-01T00:00:00Z",
      until: "2026-11-01T00:00:00Z",
    });
    // the key's address is closed, another is open: off
    const old = withList([
      closed(BASE_ADDRESS),
      open(BASE_T, OTHER_BASE),
      open(SOL_T, SOL_ADDRESS),
    ]);
    expect(old.senders.has(BASE_T)).toBe(false);
    expect(old.notes).toContain(`anchor_chain_off chain=${BASE_T} reason=address_not_published`);
    // another address is closed, the key's is open: on
    const rotated = withList([closed(OTHER_BASE), open(BASE_T, BASE_ADDRESS), open(SOL_T, SOL_ADDRESS)]); // prettier-ignore
    expect([...rotated.senders.keys()]).toEqual([BASE_T, SOL_T]);
    // the key's address closed and nothing open on that chain: off
    const ended = withList([closed(BASE_ADDRESS), open(SOL_T, SOL_ADDRESS)]);
    expect(ended.senders.has(BASE_T)).toBe(false);
    noAddress([...old.notes, ...rotated.notes, ...ended.notes]);
  });

  it("an open entry whose window has not started, or a chain missing from the list: that chain is off", () => {
    const later = withList([open(BASE_T, BASE_ADDRESS, "2026-12-21T00:00:00Z"), open(SOL_T, SOL_ADDRESS)]); // prettier-ignore
    expect([...later.senders.keys()]).toEqual([SOL_T]);
    expect(later.notes).toContain(`anchor_chain_off chain=${BASE_T} reason=address_not_published`);
    const at = withList([open(BASE_T, BASE_ADDRESS, "2026-12-20T00:00:00Z"), open(SOL_T, SOL_ADDRESS)]); // prettier-ignore
    expect(at.senders.has(BASE_T)).toBe(true);
    const missing = withList([open(SOL_T, SOL_ADDRESS)]);
    expect([...missing.senders.keys()]).toEqual([SOL_T]);
    expect(missing.notes).toContain(
      `anchor_chain_off chain=${BASE_T} reason=address_not_published`,
    );
  });

  it("a list in any order is accepted, as the API sorts it before its check", () => {
    const closed: Entry = { chain: BASE_T, address: OTHER_BASE, from: "2026-10-01T00:00:00Z", until: "2026-11-01T00:00:00Z" }; // prettier-ignore
    for (const list of [
      [open(SOL_T, SOL_ADDRESS), open(BASE_T, BASE_ADDRESS)],
      [open(BASE_T, BASE_ADDRESS), open(SOL_T, SOL_ADDRESS), closed],
    ]) {
      const s = withList(list);
      expect([...s.senders.keys()]).toEqual([BASE_T, SOL_T]);
    }
  });

  it("the size limit: a list of exactly 32,768 characters is read, one more is refused", () => {
    const json = JSON.stringify(PUBLISHED);
    expect(setup(json + " ".repeat(32_768 - json.length)).senders.size).toBe(2);
    expect(setup(json + " ".repeat(32_769 - json.length)).notes).toEqual(["anchor_off reason=addresses_refused"]); // prettier-ignore
  });

  it("an unset list turns anchoring off", () => {
    for (const list of [undefined, "", "  "]) {
      const s = setup(list);
      expect(s.chains).toEqual([]);
      expect(s.senders.size).toBe(0);
      expect(s.notes).toEqual(["anchor_off reason=addresses_unset"]);
    }
  });

  it("a refused list turns anchoring off whole, never trimmed to the entries that look right", () => {
    const refused: (string | unknown[])[] = [
      "not json",
      JSON.stringify({ addresses: PUBLISHED }),
      // a valid list made longer than the API's limit with spaces
      `${JSON.stringify(PUBLISHED)}${" ".repeat(32_769)}`,
      // an entry the contract refuses: unknown key, wrong family, until before from, unknown chain
      [...PUBLISHED, { ...open(BASE_T, OTHER_BASE), extra: 1 }],
      [open(BASE_T, SOL_ADDRESS), open(SOL_T, SOL_ADDRESS)],
      [{ ...open(BASE_T, BASE_ADDRESS), until: "2026-11-01T00:00:00Z" }, open(SOL_T, SOL_ADDRESS)],
      [...PUBLISHED, open("eip155:1", BASE_ADDRESS)],
      // a mainnet outside production, alone or beside the test networks
      [...PUBLISHED, open("eip155:8453", BASE_ADDRESS)],
      [open("eip155:8453", BASE_ADDRESS), open("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", SOL_ADDRESS)], // prettier-ignore
      // two open entries on one chain, and two windows that overlap
      [...PUBLISHED, open(BASE_T, OTHER_BASE, "2026-12-02T00:00:00Z")],
      [
        { chain: BASE_T, address: OTHER_BASE, from: "2026-10-01T00:00:00Z", until: "2026-12-05T00:00:00Z" }, // prettier-ignore
        ...PUBLISHED,
      ],
    ];
    for (const list of refused) {
      const s = typeof list === "string" ? setup(list) : withList(list);
      expect(s.senders.size, JSON.stringify(list).slice(0, 80)).toBe(0);
      expect(s.chains).toEqual([]);
      expect(s.notes).toEqual(["anchor_off reason=addresses_refused"]);
    }
  });

  it("production checks the list against the mainnets: a test network there is refused", () => {
    const prod = {
      ...STAGING,
      LEVYRAIL_ENV: "production",
      LEVYRAIL_ANCHOR_CHAINS: "eip155:8453,solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      LEVYRAIL_CHAIN_RPC_BASE_1: "a|https://a.test/k",
      LEVYRAIL_CHAIN_RPC_BASE_2: "b|https://b.test/k",
      LEVYRAIL_CHAIN_RPC_SOLANA_1: "c|https://c.test/k",
      LEVYRAIL_CHAIN_RPC_SOLANA_2: "d|https://d.test/k",
    };
    const mainnets = [
      open("eip155:8453", BASE_ADDRESS),
      open("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", SOL_ADDRESS),
    ];
    const ok = anchorSetup({ ...prod, LEVYRAIL_ANCHOR_ADDRESSES: JSON.stringify(mainnets) }, {}, NOW); // prettier-ignore
    expect(ok.senders.size).toBe(2);
    const mixed = anchorSetup({ ...prod, LEVYRAIL_ANCHOR_ADDRESSES: JSON.stringify([...mainnets, open(BASE_T, BASE_ADDRESS)]) }, {}, NOW); // prettier-ignore
    expect(mixed.notes).toEqual(["anchor_off reason=addresses_refused"]);
    // a list of test networks only, in production: refused by the network rule itself
    const tests = anchorSetup({ ...prod, LEVYRAIL_ANCHOR_ADDRESSES: JSON.stringify(PUBLISHED) }, {}, NOW); // prettier-ignore
    expect(tests.notes).toEqual(["anchor_off reason=addresses_refused"]);
  });
});

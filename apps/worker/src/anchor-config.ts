// The anchoring set-up of this worker, from its environment only (ADR-023 §5.1, §5.3 items 5–6,
// §5.4; docs/runbook/anchor-wallets.md §1). Never throws: a refused configuration turns anchoring
// off with a note, and a key, floor or fee setting that is missing, malformed or out of range turns
// off that chain only. Nothing falls back to another network. A note names the variable or the
// chain and the reason, never a key, an address or a URL.
//
// The published list (#1628, C4's condition 2 for ADR-023 PR 5b): a chain is on only when its key's
// derived address equals that chain's open entry of `LEVYRAIL_ANCHOR_ADDRESSES`, the list the API
// serves at `/.well-known/levyrail-anchor-addresses.json`. The list is parsed by the same function
// as the API's (`parseAnchorAddressList`, #1651). An unset or refused list turns anchoring off. So a record is never sent from an
// address that a verifier cannot find in the published list.
//
// Key formats (runbook §8, fixed here):
// - `LEVYRAIL_ANCHOR_KEY_BASE`: the secp256k1 private key, 64 lower-case hex digits, no `0x`.
// - `LEVYRAIL_ANCHOR_KEY_SOLANA`: the ed25519 seed (the first 32 bytes of a Solana secret key), 64
//   lower-case hex digits.
// Both are generated with `openssl rand -hex 32`, never printed to a terminal history or a log.
//
// The Base signer (ADR-023a §4): `LEVYRAIL_ANCHOR_SIGNER_BASE` unset or `local` signs with
// `LEVYRAIL_ANCHOR_KEY_BASE` as before; `cdp` asks a CDP server wallet, with
// `LEVYRAIL_ANCHOR_CDP_API_KEY_ID`, `_API_KEY_SECRET`, `_WALLET_SECRET` and the account's
// `LEVYRAIL_ANCHOR_CDP_ADDRESS`, and is refused while a local key is also set (no fallback from
// one signer to the other). CDP is not called here: a CDP that is down shows at the first sign.
import {
  CHAIN_SOURCE_VARIABLES,
  type ChainSource,
  MAX_ANCHOR_COMPUTE_UNITS,
  MAX_ANCHOR_UNIT_PRICE,
  loadChainSources,
  solanaAnchorAddress,
} from "@levyrail/connectors-verified/chain";
import { type AnchorAddressEntry, parseAnchorAddressList } from "@levyrail/contracts/api";
import { baseAnchorReader, baseAnchorSender, localBaseSigner } from "./anchor-base.js";
import { cdpBaseSigner, cdpKeysOf } from "./anchor-cdp.js";
import type { AnchorChainReader } from "./anchor-check-job.js";
import type { AnchorChainSender } from "./anchor-send-job.js";
import { solanaAnchorReader, solanaAnchorSender } from "./anchor-solana.js";
import { type ChainRpcOptions, anchorSendPort, chainReadPort } from "./chain-rpc.js";

export const ANCHOR_MAINNETS: readonly string[] = Object.freeze([
  "eip155:8453",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
]);
export const ANCHOR_TESTNETS: readonly string[] = Object.freeze([
  "eip155:84532",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
]);

export interface AnchorSetup {
  /** The configured chains, for the build job (§3); empty when anchoring is off. */
  readonly chains: readonly string[];
  readonly senders: ReadonlyMap<string, AnchorChainSender>;
  readonly readers: ReadonlyMap<string, AnchorChainReader>;
  /** Lines safe to log and to show on `/ready`. */
  readonly notes: readonly string[];
}

const KEY = /^[0-9a-f]{64}$/;
const AMOUNT = /^[0-9]{1,30}$/;
const POSITIVE = /^[1-9][0-9]{0,29}$/;

const off = (notes: string[]): AnchorSetup =>
  Object.freeze({ chains: [], senders: new Map(), readers: new Map(), notes: Object.freeze(notes) }); // prettier-ignore

const keyOf = (v: string | undefined): Uint8Array | null =>
  v !== undefined && KEY.test(v) ? Uint8Array.from(Buffer.from(v, "hex")) : null;
const amountOf = (v: string | undefined, re: RegExp): bigint | null =>
  v !== undefined && re.test(v) ? BigInt(v) : null;

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The Base signer of `env` (ADR-023a §4), or the reason it is refused. Never throws. */
const baseSigner = (env: Readonly<Record<string, string | undefined>>) => {
  const kind = env.LEVYRAIL_ANCHOR_SIGNER_BASE;
  if (kind === undefined || kind === "" || kind === "local") {
    const key = keyOf(env.LEVYRAIL_ANCHOR_KEY_BASE);
    if (key === null) return { ok: false, reason: "key_base" } as const;
    try {
      // a key out of the curve's range is refused here
      return { ok: true, signer: localBaseSigner(key) } as const;
    } catch {
      return { ok: false, reason: "key_base" } as const;
    }
  }
  if (kind !== "cdp") return { ok: false, reason: "signer_base" } as const;
  if (env.LEVYRAIL_ANCHOR_KEY_BASE !== undefined && env.LEVYRAIL_ANCHOR_KEY_BASE !== "")
    return { ok: false, reason: "key_base_with_cdp" } as const;
  const address = env.LEVYRAIL_ANCHOR_CDP_ADDRESS;
  if (address === undefined || !EVM_ADDRESS.test(address)) return { ok: false, reason: "cdp_address" } as const; // prettier-ignore
  const keys = cdpKeysOf(
    env.LEVYRAIL_ANCHOR_CDP_API_KEY_ID,
    env.LEVYRAIL_ANCHOR_CDP_API_KEY_SECRET,
    env.LEVYRAIL_ANCHOR_CDP_WALLET_SECRET,
  );
  if (keys === null) return { ok: false, reason: "cdp_credentials" } as const;
  return { ok: true, signer: cdpBaseSigner({ address: address.toLowerCase(), keys }) } as const; // prettier-ignore
};

const baseSettings = (env: Readonly<Record<string, string | undefined>>) => {
  const signed = baseSigner(env);
  if (!signed.ok) return signed;
  const signer = signed.signer;
  const minBalance = amountOf(env.LEVYRAIL_ANCHOR_MIN_BALANCE_BASE, AMOUNT);
  if (minBalance === null) return { ok: false, reason: "min_balance_base" } as const;
  const maxFeePerGas = amountOf(env.LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE, POSITIVE);
  if (maxFeePerGas === null) return { ok: false, reason: "max_fee_per_gas_base" } as const;
  return { ok: true, value: { signer, minBalance, maxFeePerGas } } as const;
};

const solanaSettings = (env: Readonly<Record<string, string | undefined>>) => {
  const seed = keyOf(env.LEVYRAIL_ANCHOR_KEY_SOLANA);
  if (seed === null) return { ok: false, reason: "key_solana" } as const;
  const minBalance = amountOf(env.LEVYRAIL_ANCHOR_MIN_BALANCE_SOLANA, AMOUNT);
  if (minBalance === null) return { ok: false, reason: "min_balance_solana" } as const;
  const price = amountOf(env.LEVYRAIL_ANCHOR_CU_PRICE_SOLANA, POSITIVE);
  if (price === null || price > MAX_ANCHOR_UNIT_PRICE) return { ok: false, reason: "cu_price_solana" } as const; // prettier-ignore
  const limit = amountOf(env.LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA, POSITIVE);
  if (limit === null || limit > MAX_ANCHOR_COMPUTE_UNITS) return { ok: false, reason: "cu_limit_solana" } as const; // prettier-ignore
  return { ok: true, value: { seed, minBalance, computeUnitPrice: price, computeUnitLimit: limit } } as const; // prettier-ignore
};

/**
 * Each chain's open entry (`until` null) of `LEVYRAIL_ANCHOR_ADDRESSES`, or null when the list is
 * refused. The list is parsed by the API's own parser (`parseAnchorAddressList`, #1651), so the
 * worker and the API accept and refuse exactly the same lists. A refused list is refused whole,
 * never trimmed; the parsed list has no overlap, so at most one open entry per chain.
 */
const openAddresses = (
  raw: string,
  runtime: "production" | "staging" | "development",
): ReadonlyMap<string, AnchorAddressEntry> | null => {
  const list = parseAnchorAddressList(raw, runtime);
  if (!list.ok) return null;
  return new Map(list.addresses.filter((e) => e.until === null).map((e) => [e.chain, e]));
};

/**
 * The anchoring set-up from `env`. `rpc` reaches the transport only; it never sets a trust store
 * (`ca`) here: the entry point passes none, so production keeps the system's certificates (C4, #1571).
 */
export function anchorSetup(
  env: Readonly<Record<string, string | undefined>>,
  given: Omit<ChainRpcOptions, "ca"> = {},
  now: number = Date.now(),
): AnchorSetup {
  // rebuilt without `ca` at run time too: the type alone lets a wider object carry one through
  const rpc = Object.fromEntries(Object.entries(given).filter(([k]) => k !== "ca")) as Omit<
    ChainRpcOptions,
    "ca"
  >;
  const raw = env.LEVYRAIL_ANCHOR_CHAINS;
  if (raw === undefined || raw.trim() === "") return off(["anchor_off reason=no_chains"]);
  const runtime = env.LEVYRAIL_ENV;
  if (runtime !== "production" && runtime !== "staging" && runtime !== "development")
    return off(["anchor_off reason=levyrail_env"]);
  const chains = raw.split(",").map((c) => c.trim());
  const known = [...ANCHOR_MAINNETS, ...ANCHOR_TESTNETS];
  if (chains.some((c) => !known.includes(c)) || new Set(chains).size !== chains.length)
    return off(["anchor_off reason=chains_malformed"]);
  const allowed = runtime === "production" ? ANCHOR_MAINNETS : ANCHOR_TESTNETS;
  if (chains.some((c) => !allowed.includes(c)))
    return off([`anchor_off reason=${runtime === "production" ? "test_network_in_production" : "mainnet_outside_production"}`]); // prettier-ignore

  const rawAddresses = env.LEVYRAIL_ANCHOR_ADDRESSES;
  if (rawAddresses === undefined || rawAddresses.trim() === "")
    return off(["anchor_off reason=addresses_unset"]);
  const open = openAddresses(rawAddresses, runtime);
  if (open === null) return off(["anchor_off reason=addresses_refused"]);
  // the key's address is the chain's open entry, and that entry's window has started: a record
  // sent before `from` would not count for a verifier (ADR-023 §5.4)
  const published = (chain: string, address: string): boolean => {
    const e = open.get(chain);
    return e !== undefined && e.address === address && Date.parse(e.from) <= now;
  };

  const { sources, notes: sourceNotes } = loadChainSources(env);
  const read = chainReadPort(rpc);
  const senders = new Map<string, AnchorChainSender>();
  const readers = new Map<string, AnchorChainReader>();
  const notes: string[] = [];
  for (const chain of chains) {
    const two: readonly ChainSource[] = sources[chain] ?? [];
    const first = two[0];
    if (two.length !== 2 || first === undefined) {
      // which variable was refused and why: the variable name and its label only, never the URL
      const ours: readonly string[] = CHAIN_SOURCE_VARIABLES[chain as keyof typeof CHAIN_SOURCE_VARIABLES]; // prettier-ignore
      for (const n of sourceNotes.filter((x) => ours.includes(x.variable)))
        notes.push(`anchor_source_refused chain=${chain} variable=${n.variable} label=${n.label ?? "-"} problem=${n.problem}`); // prettier-ignore
      notes.push(`anchor_chain_off chain=${chain} reason=two_sources_needed`);
      continue;
    }
    if (chain.startsWith("eip155:")) {
      const b = baseSettings(env);
      if (!b.ok) {
        notes.push(`anchor_chain_off chain=${chain} reason=${b.reason}`);
        continue;
      }
      const { signer, ...limits } = b.value;
      const address = signer.address;
      if (!published(chain, address)) {
        notes.push(`anchor_chain_off chain=${chain} reason=address_not_published`);
        continue;
      }
      const send = anchorSendPort(address, first, rpc);
      const config = { chain, signer, ...limits, sources: two, send, read };
      senders.set(chain, baseAnchorSender(config));
      readers.set(chain, baseAnchorReader(config));
    } else {
      const v = solanaSettings(env);
      if (!v.ok) {
        notes.push(`anchor_chain_off chain=${chain} reason=${v.reason}`);
        continue;
      }
      const address = solanaAnchorAddress(v.value.seed);
      if (!published(chain, address)) {
        notes.push(`anchor_chain_off chain=${chain} reason=address_not_published`);
        continue;
      }
      const send = anchorSendPort(address, first, rpc);
      const config = { chain, ...v.value, sources: two, send, read };
      senders.set(chain, solanaAnchorSender(config));
      readers.set(chain, solanaAnchorReader(config));
    }
    notes.push(`anchor_chain_on chain=${chain}`);
  }
  return Object.freeze({
    chains: Object.freeze(chains),
    senders,
    readers,
    notes: Object.freeze(notes),
  });
}

// The published anchor addresses (ADR-023 §5.4): `LEVYRAIL_ANCHOR_ADDRESSES`, a JSON array of
// `{chain, address, from, until}`, read once at start-up and turned into the answer of
// `GET /.well-known/levyrail-anchor-addresses.json`. Nothing here is a secret: an address is public
// by design. Rule 16: the list comes from the environment only, never from a table or a request.
//
// What the contract (`AnchorAddressesResponse`) already refuses: overlapping windows on one chain,
// a second open entry for a chain, an address of the wrong family, `until <= from`, a chain off the
// closed list, any key it does not name. What only this file knows: which networks the environment
// may name (production: mainnets only; every other environment: test networks only; an unknown
// `LEVYRAIL_ENV` names none), and the issuer (the receipt issuer of ADR-018a).
import {
  ANCHOR_TEST_CHAINS,
  AnchorAddressEntry,
  AnchorAddressesResponse,
  type AnchorChain,
} from "@levyrail/contracts/api";

/** The variable's size limit, in UTF-16 code units: 100 entries of at most ~250 characters, with room for spacing. */
const MAX_LENGTH = 32_768;

/**
 * Why a list is refused. A reason is a fixed word, never a value of the list or a parser message:
 * the log line and the tests name only this.
 */
export type AnchorAddressesRefusal =
  | "not_json"
  | "too_long"
  | "not_an_array"
  | "entry_invalid"
  | "network_not_allowed"
  | "list_invalid"
  | "environment_unknown"
  | "no_issuer";

export type AnchorAddressesResult =
  | { readonly ok: true; readonly body: AnchorAddressesResponse }
  | { readonly ok: false; readonly reason: AnchorAddressesRefusal };

const bad = (reason: AnchorAddressesRefusal): AnchorAddressesResult => ({ ok: false, reason });

/** Sorted by chain, then by `from`, byte by byte, as the contract requires of the answer. */
const compare = (a: AnchorAddressEntry, b: AnchorAddressEntry): number =>
  a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : Date.parse(a.from) - Date.parse(b.from);

/**
 * Checks `raw` against the contract and the environment (ADR-023 §5.4, C4's conditions 1 and 3).
 * `env` is the checked `LEVYRAIL_ENV`: `production` serves mainnets only, `staging` and
 * `development` test networks only, anything else serves nothing. Entries are never dropped: a
 * list that has a closed entry and an open one is served whole, and one the contract refuses is
 * refused whole, never trimmed to what looks right.
 */
export function parseAnchorAddresses(
  raw: string,
  issuer: string,
  env: string | undefined,
): AnchorAddressesResult {
  if (env !== "production" && env !== "staging" && env !== "development")
    return bad("environment_unknown");
  if (raw.length > MAX_LENGTH) return bad("too_long");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return bad("not_json");
  }
  if (!Array.isArray(json)) return bad("not_an_array");
  const entries: AnchorAddressEntry[] = [];
  for (const item of json as unknown[]) {
    const e = AnchorAddressEntry.safeParse(item);
    if (!e.success) return bad("entry_invalid");
    entries.push(e.data);
  }
  const testNetwork = (chain: AnchorChain): boolean => ANCHOR_TEST_CHAINS.includes(chain);
  // Production names mainnets only; every other environment names test networks only.
  if (entries.some((e) => testNetwork(e.chain) === (env === "production")))
    return bad("network_not_allowed");
  const body = AnchorAddressesResponse.safeParse({
    issuer,
    addresses: [...entries].sort(compare),
  });
  return body.success ? { ok: true, body: body.data } : bad("list_invalid");
}

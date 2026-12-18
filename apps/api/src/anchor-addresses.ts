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
import { AnchorAddressesResponse, parseAnchorAddressList } from "@levyrail/contracts/api";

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
  // The list itself is parsed by the contract's `parseAnchorAddressList`, the function the worker
  // uses too (#1651), so both accept and refuse exactly the same lists. What stays here is the
  // issuer, which the contract does not check, and the check of the whole answer.
  const list = parseAnchorAddressList(raw, env);
  if (!list.ok) return bad(list.reason);
  const body = AnchorAddressesResponse.safeParse({ issuer, addresses: list.addresses });
  return body.success ? { ok: true, body: body.data } : bad("list_invalid");
}

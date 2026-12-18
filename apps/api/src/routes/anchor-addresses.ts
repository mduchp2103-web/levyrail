// `GET /.well-known/levyrail-anchor-addresses.json` (docs/api-spec-v1.md §6.6e, ADR-023 §5.4): the
// addresses that anchor receipts on chain, with the window each one was in use. No credential: no
// header or cookie is read, and the route reads no table, since the list is the checked value of
// `LEVYRAIL_ANCHOR_ADDRESSES` (start-up, rule 16). The app's per-IP limiter does use the database,
// behind the role gate, as for the receipt keys (app.ts). Entries are never removed: a retired address
// keeps its `until`, so an old anchor stays explainable. A verifier library never fetches this on
// its own (ADR-023 §5.4); the caller passes the address and window it trusts. The answer is
// cacheable for five minutes, never `no-store`.
import { problem } from "@levyrail/contracts";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import type { AnchorAddressesResult } from "../anchor-addresses.js";
import type { ApiDeps } from "../deps.js";
import { sendProblem } from "../problems.js";

const PUBLIC_CACHE = { "Cache-Control": "public, max-age=300" } as const;
const NO_STORE = { "Cache-Control": "no-store" } as const;
/** A configuration gap has no known end: a constant, as long as the cache window of a `200`. */
const RETRY = { "Retry-After": "300" } as const;

export const ANCHOR_ADDRESSES_PATH = "/.well-known/levyrail-anchor-addresses.json";

export function registerAnchorAddressesRoute(app: Hono<Env>, deps: ApiDeps): void {
  const list: AnchorAddressesResult | undefined = deps.anchorAddresses;
  // A refusal is logged once, at start, by the wiring; here it only decides the answer.
  app.get(ANCHOR_ADDRESSES_PATH, (c) => {
    // Not configured, or refused: no list is guessed and none is trimmed (a verifier would read a
    // missing address as a different one). 503, never an empty list that looks complete.
    if (list === undefined || !list.ok)
      return sendProblem(problem("service_unavailable"), { ...NO_STORE, ...RETRY });
    return c.json(list.body, 200, PUBLIC_CACHE);
  });
}

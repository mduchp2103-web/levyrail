// The counted client address of one request, for every per-address limit (ADR-005 §2.5, §13). It reads the
// request through `countedClientAddress`; `null` means "refuse with 503", as every caller already does for a
// proxy chain that is not the configured one. A forwarder secret that does not match, and a header the edge
// sent that is no address, are logged as one fixed line at most once a minute, with the count of the lines left out: the request is counted at the
// chain address as if the headers were absent, and the log never holds a header value or the secret.
import type { Context } from "hono";
import { type ClientAddressSource, CHAIN_SOURCE, countedClientAddress } from "./client-address.js";

const MISMATCH_LOG_EVERY_MS = 60_000;
let lastMismatchLog = 0;
let suppressed = 0;

export interface AddressLogger {
  readonly error: (message: string) => void;
}

export function requestClientIp(
  c: Context,
  options: {
    readonly source: ClientAddressSource | undefined;
    readonly hops: number;
    readonly socketAddress: string | undefined;
    readonly logger?: AddressLogger | undefined;
    readonly now?: () => number;
  },
): string | null {
  const r = countedClientAddress({
    source: options.source ?? CHAIN_SOURCE,
    hops: options.hops,
    forwardedFor: c.req.header("X-Forwarded-For"),
    socketAddress: options.socketAddress,
    // A closure, not `c.req.header`: the bare method loses `this`.
    header: (name) => c.req.header(name),
  });
  if (!r.ok) {
    options.logger?.error("client address: the trusted front named an address that is none");
    return null;
  }
  if (r.mismatch) {
    const at = (options.now ?? Date.now)();
    if (at - lastMismatchLog >= MISMATCH_LOG_EVERY_MS) {
      lastMismatchLog = at;
      const skipped = suppressed;
      suppressed = 0;
      options.logger?.error(
        `client address: a front header was sent that is not accepted (${skipped} more since the last line)`,
      );
    } else suppressed += 1;
  }
  return r.ip;
}

/** For tests: forget the throttle. */
export function resetAddressLogThrottle(): void {
  lastMismatchLog = 0;
  suppressed = 0;
}

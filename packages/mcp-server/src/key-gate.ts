/**
 * The share of the API's budget that keys it has not accepted yet may spend (F13-25 / R7-2, #844;
 * docs/integrations/mcp-server.md, "Rate limits of the HTTP entry", point 7). Every call this entry
 * forwards reaches the API from one egress address, and the API counts that address before it reads
 * the key: without this, junk keys of the right shape, one per request, spend that count for every
 * tenant. A key is "accepted" once the API answers one of its calls with anything but 401, 429 or a
 * 5xx (a 403 is a live key without the scope); until then each of its calls to the API takes one from
 * a per-address and a global count, and when either is spent the call is answered here with a 429
 * problem and never sent. A key the API answered 401 is answered here with a 401 problem for the rest
 * of the window, and loses an earlier acceptance (a revoked key). The API still decides every call
 * that is sent; nothing here lets a call through that the API would refuse. A key is only ever seen
 * here as its SHA-256; nothing here is logged or returned.
 */
import { createHash } from "node:crypto";
import { Counters, addressBucket, type RateConfig } from "./rate-limit.js";

/** How long an accepted key skips the share after its last accepted call. */
export const ACCEPTED_MS = 15 * 60_000;

/** Expiry times by id, at most `max` ids: the least recently set is dropped. */
class Marks {
  private readonly entries = new Map<string, number>();
  constructor(private readonly max: number) {}
  get size(): number {
    return this.entries.size;
  }
  has(id: string, now: number): boolean {
    const until = this.entries.get(id);
    if (until === undefined) return false;
    if (until > now) return true;
    this.entries.delete(id);
    return false;
  }
  set(id: string, until: number): void {
    this.entries.delete(id);
    this.entries.set(id, until);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.max) break;
      this.entries.delete(oldest);
    }
  }
  delete(id: string): void {
    this.entries.delete(id);
  }
}

const PROBLEM_BASE = "https://levyrail.com/problems/";

/** A problem made here, of the API's catalogue (`packages/contracts/src/problem.ts`). */
function localProblem(
  code: "rate_limited" | "unauthorized",
  headers: Record<string, string> = {},
): Response {
  const body =
    code === "rate_limited"
      ? {
          type: PROBLEM_BASE + code,
          title: "Too many requests",
          status: 429,
          code,
          retryable: true,
          detail: "Too many calls with API keys that are not accepted yet. Try again later.",
        }
      : {
          type: PROBLEM_BASE + code,
          title: "Authentication required",
          status: 401,
          code,
          retryable: false,
        };
  return new Response(JSON.stringify(body), {
    status: body.status,
    headers: {
      "content-type": "application/problem+json",
      "cache-control": "no-store",
      ...(code === "unauthorized" ? { "www-authenticate": "Bearer" } : {}),
      ...headers,
    },
  });
}

export interface KeyGate {
  /** The `fetch` of one request's client: `key` is that request's key, `address` its client's. */
  fetchFor(key: string, address: string | null): typeof fetch;
  /** Whether the API has accepted `key` recently, for tests. */
  proven(key: string): boolean;
  /** The number of ids held per map, for the bound's test. */
  sizes(): { proven: number; refused: number; unprovenPerIp: number; unproven: number };
}

export function createKeyGate(
  config: RateConfig,
  now: () => number = Date.now,
  base: typeof fetch = (...a: Parameters<typeof fetch>) => fetch(...a),
): KeyGate {
  const accepted = new Marks(config.maxEntries);
  const refused = new Marks(config.maxEntries);
  const perIp = new Counters(config.unprovenPerIp, config.windowMs, config.maxEntries);
  const all = new Counters(config.unproven, config.windowMs, 1);
  const hash = (key: string) => createHash("sha256").update(key).digest("hex");
  return {
    fetchFor(key, address) {
      const id = hash(key);
      const bucket = address === null ? null : addressBucket(address);
      return async (input, init) => {
        const t = now();
        if (refused.has(id, t)) return localProblem("unauthorized");
        if (!accepted.has(id, t)) {
          const counts: [Counters, string][] = [[all, "all"]];
          if (bucket !== null) counts.push([perIp, bucket]);
          // look at both before counting in either: a refusal by one spends none of the other
          for (const [counters, cid] of counts) {
            const wait = counters.peek(cid, t);
            if (wait > 0) return localProblem("rate_limited", { "retry-after": String(wait) });
          }
          for (const [counters, cid] of counts) counters.take(cid, t);
        }
        const res = await base(input, init);
        const after = now();
        if (res.status === 401) {
          accepted.delete(id);
          refused.set(id, after + config.windowMs);
        } else if (res.status !== 429 && res.status < 500) accepted.set(id, after + ACCEPTED_MS);
        return res;
      };
    },
    proven: (key) => accepted.has(hash(key), now()),
    sizes: () => ({
      proven: accepted.size,
      refused: refused.size,
      unprovenPerIp: perIp.size,
      unproven: all.size,
    }),
  };
}

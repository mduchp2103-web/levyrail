/**
 * The share of the API's budget that keys it has not accepted yet may spend (F13-25 / R7-2, #844;
 * docs/integrations/mcp-server.md, "Rate limits of the HTTP entry", point 7). Every call this entry
 * forwards reaches the API from one egress address, and the API counts that address before it reads
 * the key: without this, junk keys of the right shape, one per request, spend that count for every
 * tenant.
 *
 * A key is "accepted" once the API answers one of its calls with a 2xx, or with a 4xx problem of the
 * API's own other than `unauthorized`, `rate_limited` and `not_found` (a 403 `forbidden_scope` is a
 * live key without the scope); an answer of anything else in front of the API accepts nothing. Until
 * then each of its calls to the API takes one from a per-address count and from one of three global
 * pools: clean (an address's first call of a window), overflow (its further calls), and suspect (an
 * address that sent a refused key in the last `SUSPECT_WINDOWS` windows, or no usable address). Junk
 * from known addresses spends only the suspect pool; holding the other two needs fresh addresses. When a count is spent the call is answered here with a 429 problem and never sent.
 * A key the API answered 401 is answered here with a 401 problem for the rest of the window, and loses
 * an earlier acceptance (a revoked key). The API still decides every call that is sent; nothing here
 * lets a call through that the API would refuse. A key is only ever seen here as its SHA-256; nothing
 * here is logged or returned.
 */
import { createHash } from "node:crypto";
import { Counters, addressBucket, type RateConfig } from "./rate-limit.js";

/**
 * How long an accepted key skips the share after its last accepted call. Long: losing it only puts a
 * key back on the share, and a key the API refuses again loses it at once. It is process memory, so a
 * restart forgets it.
 */
export const ACCEPTED_MS = 24 * 60 * 60_000;

const PROBLEM_BASE = "https://levyrail.com/problems/";

/** How many windows an address that sent a refused key stays out of the clean pool (renewed on each). */
export const SUSPECT_WINDOWS = 10;

/** Codes of the API that say nothing about the key being live. */
const NEUTRAL_CODES = new Set(["unauthorized", "rate_limited", "not_found"]);

/**
 * Whether this answer shows the key is live: a 2xx, or a 4xx problem of the API's own catalogue.
 * This holds only because every route a tool calls answers `401` to a key that does not exist before
 * it looks at anything else (C14 checked every route of `openapi.json`, 26/12). A new tool that calls
 * a route answering such a key otherwise (`session_required`, `/public/*`, `/v1/auth/providers`) must
 * read this rule again, or a junk key becomes accepted and skips the share.
 */
async function showsLiveKey(res: Response): Promise<boolean> {
  if (res.status >= 200 && res.status < 300) return true;
  if (res.status < 400 || res.status >= 500 || res.status === 401 || res.status === 429)
    return false;
  if (!/^application\/problem\+json\b/i.test(res.headers.get("content-type") ?? "")) return false;
  try {
    const body: unknown = await res.clone().json();
    if (typeof body !== "object" || body === null) return false;
    const code = (body as Record<string, unknown>).code;
    const type = (body as Record<string, unknown>).type;
    return typeof code === "string" && !NEUTRAL_CODES.has(code) && type === PROBLEM_BASE + code;
  } catch {
    return false;
  }
}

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
  sizes(): {
    proven: number;
    refused: number;
    unprovenPerIp: number;
    suspect: number;
    cleanTaken: number;
  };
}

export function createKeyGate(
  config: RateConfig,
  now: () => number = Date.now,
  base: typeof fetch = (...a: Parameters<typeof fetch>) => fetch(...a),
): KeyGate {
  const accepted = new Marks(config.maxEntries);
  const refused = new Marks(config.maxEntries);
  const perIp = new Counters(config.unprovenPerIp, config.windowMs, config.maxEntries);
  // three global pools, `unproven` each. The clean pool gives each address at most one call a window,
  // and none to an address that sent a key the API refused in the last SUSPECT_WINDOWS windows:
  // holding it needs a fresh address per call. The overflow pool takes the further calls of addresses
  // that are not suspect (a shared egress with several new keys). The suspect pool takes the calls of
  // suspect addresses and of calls with no usable address, so junk from known addresses spends only it.
  const clean = new Counters(config.unproven, config.windowMs, 1);
  const overflow = new Counters(config.unproven, config.windowMs, 1);
  const dirty = new Counters(config.unproven, config.windowMs, 1);
  const cleanTaken = new Marks(config.maxEntries);
  const suspect = new Marks(config.maxEntries);
  const hash = (key: string) => createHash("sha256").update(key).digest("hex");
  return {
    fetchFor(key, address) {
      const id = hash(key);
      const bucket = address === null ? null : addressBucket(address);
      return async (input, init) => {
        const t = now();
        if (refused.has(id, t)) return localProblem("unauthorized");
        if (!accepted.has(id, t)) {
          const isSuspect = bucket === null || suspect.has(bucket, t);
          const fromClean = !isSuspect && !cleanTaken.has(bucket, t);
          const pool = isSuspect ? dirty : fromClean ? clean : overflow;
          const counts: [Counters, string][] = [[pool, "all"]];
          if (bucket !== null) counts.push([perIp, bucket]);
          // look at both before counting in either: a refusal by one spends none of the other
          for (const [counters, cid] of counts) {
            const wait = counters.peek(cid, t);
            if (wait > 0) return localProblem("rate_limited", { "retry-after": String(wait) });
          }
          for (const [counters, cid] of counts) counters.take(cid, t);
          if (fromClean) cleanTaken.set(bucket, t + config.windowMs);
        }
        const res = await base(input, init);
        const after = now();
        if (res.status === 401) {
          accepted.delete(id);
          refused.set(id, after + config.windowMs);
          if (bucket !== null) suspect.set(bucket, after + SUSPECT_WINDOWS * config.windowMs);
        } else if (await showsLiveKey(res)) accepted.set(id, after + ACCEPTED_MS);
        return res;
      };
    },
    proven: (key) => accepted.has(hash(key), now()),
    sizes: () => ({
      proven: accepted.size,
      refused: refused.size,
      unprovenPerIp: perIp.size,
      suspect: suspect.size,
      cleanTaken: cleanTaken.size,
    }),
  };
}

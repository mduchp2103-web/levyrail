/**
 * The rate limits of the HTTP entry (docs/integrations/mcp-server.md, "Rate limits of the HTTP
 * entry"): by the key first, by the client's address second, in memory, bounded. Every request this
 * entry forwards reaches the API from one egress address, so these limits are what keeps one
 * tenant's burst, or a flood of key-shaped garbage, from refusing another tenant. A key is only ever
 * seen here as its SHA-256; nothing here is logged or returned.
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { ConfigError } from "./config.js";

export interface RateConfig {
  readonly windowMs: number;
  readonly perKey: number;
  readonly perIpAnonymous: number;
  readonly perIp: number;
  readonly maxEntries: number;
  /**
   * Calls to the API with a key it has not accepted yet, per window (F13-25, #844): per client
   * address, and in each of three global pools (key-gate.ts). Every call reaches the API from this
   * service's one egress address, which the API counts before it reads the key, so three times
   * `unproven` stays well below its 120 a minute.
   */
  readonly unprovenPerIp: number;
  readonly unproven: number;
  /** Proxies in front of this process: the address is that element from the right of `X-Forwarded-For`. */
  readonly trustedProxyHops: number;
}

export const DEFAULT_RATE: RateConfig = {
  windowMs: 60_000,
  perKey: 120,
  perIpAnonymous: 30,
  perIp: 600,
  maxEntries: 10_000,
  unprovenPerIp: 5,
  unproven: 10,
  trustedProxyHops: 0,
};

const WHOLE = /^[1-9][0-9]{0,6}$/;

function whole(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
  min = 1,
  max = 1_000_000,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = min === 0 && raw === "0" ? 0 : WHOLE.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < min || n > max)
    // the name, never the value
    throw new ConfigError(`${name} must be a whole number from ${String(min)} to ${String(max)}`);
  return n;
}

export function loadRateConfig(env: Readonly<Record<string, string | undefined>>): RateConfig {
  const d = DEFAULT_RATE;
  // in production the address is only right with the measured chain (render.yaml): a missing value
  // would count the proxy in front, one address for every client (C14 on F13-25, as the API does)
  const hops = env.LEVYRAIL_MCP_TRUSTED_PROXY_HOPS;
  if (env.NODE_ENV === "production" && (hops === undefined || hops === ""))
    throw new ConfigError(
      "LEVYRAIL_MCP_TRUSTED_PROXY_HOPS must be set in production: the number of proxies in front that add to X-Forwarded-For",
    );
  return {
    windowMs: whole(env, "LEVYRAIL_MCP_RATE_WINDOW_SECONDS", d.windowMs / 1000) * 1000,
    perKey: whole(env, "LEVYRAIL_MCP_RATE_PER_KEY", d.perKey),
    perIpAnonymous: whole(env, "LEVYRAIL_MCP_RATE_PER_IP_ANONYMOUS", d.perIpAnonymous),
    perIp: whole(env, "LEVYRAIL_MCP_RATE_PER_IP", d.perIp),
    maxEntries: whole(env, "LEVYRAIL_MCP_RATE_MAX_ENTRIES", d.maxEntries),
    unprovenPerIp: whole(env, "LEVYRAIL_MCP_RATE_UNPROVEN_PER_IP", d.unprovenPerIp),
    unproven: whole(env, "LEVYRAIL_MCP_RATE_UNPROVEN", d.unproven),
    trustedProxyHops: whole(env, "LEVYRAIL_MCP_TRUSTED_PROXY_HOPS", d.trustedProxyHops, 0, 10),
  };
}

/**
 * One text per address, or null when the string is not an IP literal: an IPv4-mapped IPv6 address
 * is its IPv4 form, IPv6 is lower case with zero runs compressed (the rule of the API's `clientIp`,
 * so one client has one bucket).
 */
export function canonicalIp(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const kind = isIP(raw);
  if (kind === 4) return raw;
  if (kind !== 6 || raw.includes("%")) return null;
  const host = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped?.[1] === undefined || mapped[2] === undefined) return host;
  const hi = Number.parseInt(mapped[1], 16);
  const lo = Number.parseInt(mapped[2], 16);
  return `${String(hi >> 8)}.${String(hi & 255)}.${String(lo >> 8)}.${String(lo & 255)}`;
}

/**
 * The client's address. With no proxy in front (`hops` 0) it is the socket's own and the header is
 * ignored; behind `hops` proxies it is that element from the right of `X-Forwarded-For`, never a
 * left-hand entry (a client can write those). Not an IP, or a chain too short: `null`.
 */
export function clientAddress(
  forwardedFor: string | null,
  socketAddress: string | undefined,
  hops: number,
): string | null {
  if (hops === 0) return canonicalIp(socketAddress);
  const chain = (forwardedFor ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  return canonicalIp(chain[chain.length - hops]);
}

interface Entry {
  count: number;
  resetAt: number;
}

/** A fixed-window counter per id, at most `max` ids: the least recently used is dropped. */
export class Counters {
  private readonly entries = new Map<string, Entry>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly max: number,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** The live entry of `id`, or a fresh one. A window that ended, or one further ahead than a window
   * (the clock stepped back), is over. */
  private current(id: string, now: number): Entry {
    const found = this.entries.get(id);
    return found !== undefined && found.resetAt > now && found.resetAt <= now + this.windowMs
      ? found
      : { count: 0, resetAt: now + this.windowMs };
  }

  private touch(id: string, entry: Entry): void {
    // delete then set: the Map's order is the order of last use
    this.entries.delete(id);
    this.entries.set(id, entry);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.max) break;
      this.entries.delete(oldest);
    }
  }

  /** `0` when one more request fits, else the whole seconds to wait. Counts nothing. */
  peek(id: string, now: number): number {
    const entry = this.current(id, now);
    this.touch(id, entry);
    return entry.count + 1 > this.limit ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 0;
  }

  /** Counts one request that was let through. */
  take(id: string, now: number): void {
    const entry = this.current(id, now);
    entry.count += 1;
    this.touch(id, entry);
  }
}

/**
 * The bucket of an address: an IPv4 address as it is, an IPv6 address by its /64, because one client
 * holds a whole /64 and would otherwise have 2^64 buckets.
 */
export function addressBucket(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail = ""] = address.split("::");
  const front = head === "" ? [] : head.split(":");
  const back = tail === "" ? [] : tail.split(":");
  const groups = address.includes("::")
    ? [...front, ...Array<string>(8 - front.length - back.length).fill("0"), ...back]
    : front;
  return `${groups
    .slice(0, 4)
    .map((g) => g.padStart(4, "0"))
    .join(":")}::/64`;
}

export interface RateInput {
  /** The bearer key of the accepted shape, or `null` when there is none to forward. */
  readonly key: string | null;
  /** The client's address, or `null` when there is no usable one. */
  readonly address: string | null;
  /**
   * Whether the API has accepted `key` (key-gate.ts). `false`: a quarter of the address's cap is
   * closed to it, so junk keys of one address leave that to the accepted keys behind it.
   */
  readonly accepted?: boolean;
}

export interface RateLimiter {
  /** `0` when the request may go on, else the `Retry-After` seconds. */
  check(input: RateInput): number;
  /** The number of ids held per bucket, for the bound's test. */
  readonly sizes: () => { perKey: number; perIpAnonymous: number; perIp: number };
}

export function createRateLimiter(config: RateConfig, now: () => number = Date.now): RateLimiter {
  const mk = (limit: number) => new Counters(limit, config.windowMs, config.maxEntries);
  const perKey = mk(config.perKey);
  const perIpAnonymous = mk(config.perIpAnonymous);
  const perIp = mk(config.perIp);
  const perIpUnaccepted = mk(config.perIp - Math.floor(config.perIp / 4));
  return {
    check({ key, address, accepted = true }) {
      const t = now();
      const bucket = address === null ? null : addressBucket(address);
      // every bucket that applies, the tenant's own first
      const buckets: [Counters, string][] = [];
      if (key !== null) buckets.push([perKey, createHash("sha256").update(key).digest("hex")]);
      // an address that cannot be read shares one anonymous bucket: such a request is a 401 and hurts
      // no tenant (a keyed request with no address is limited by its key only)
      else buckets.push([perIpAnonymous, bucket ?? "-"]);
      if (bucket !== null) buckets.push([perIp, bucket]);
      if (bucket !== null && key !== null && !accepted) buckets.push([perIpUnaccepted, bucket]);
      // look at all of them before counting in any: a refusal by one spends none of the others, so
      // neither the address cap nor a tenant's own count is drawn on by a request that never went on
      for (const [counters, id] of buckets) {
        const wait = counters.peek(id, t);
        if (wait > 0) return wait;
      }
      for (const [counters, id] of buckets) counters.take(id, t);
      return 0;
    },
    sizes: () => ({
      perKey: perKey.size,
      perIpAnonymous: perIpAnonymous.size,
      perIp: perIp.size,
    }),
  };
}

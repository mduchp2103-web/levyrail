import { randomBytes } from "node:crypto";

export interface UuidV7Options {
  /** Unix time in milliseconds. Default `Date.now`. */
  readonly now?: () => number;
  /** `n` random bytes. Default `crypto.randomBytes`. */
  readonly random?: (n: number) => Uint8Array;
}

const RAND_BITS = 74n; // 12 bits rand_a + 62 bits rand_b (RFC 9562 §5.7)
const RAND_MAX = (1n << RAND_BITS) - 1n;
const MAX_MS = 2 ** 48 - 1;

/**
 * Returns a UUIDv7 generator (RFC 9562 §5.7). Within one generator every id is strictly
 * greater than the previous one, even in the same millisecond or if the clock steps back:
 * the 74 random bits are then the previous value plus one (RFC 9562 §6.2, method 2),
 * and on overflow the timestamp moves forward by one millisecond.
 */
export function createUuidV7(options: UuidV7Options = {}): () => string {
  const now = options.now ?? Date.now;
  const random = options.random ?? ((n: number) => randomBytes(n));
  let lastMs = -1;
  let lastRand = 0n;
  return () => {
    let ms = Math.floor(now());
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_MS) {
      throw new RangeError(`UUIDv7 timestamp out of range: ${String(ms)}`);
    }
    let rand: bigint;
    if (ms > lastMs) {
      const bytes = random(10);
      if (bytes.length < 10) throw new RangeError("UUIDv7 random source returned too few bytes");
      rand = 0n;
      for (const b of bytes) rand = (rand << 8n) | BigInt(b);
      rand &= RAND_MAX;
    } else {
      ms = lastMs;
      rand = lastRand + 1n;
      if (rand > RAND_MAX) {
        ms += 1;
        rand = 0n;
      }
    }
    lastMs = ms;
    lastRand = rand;
    const randA = rand >> 62n; // 12 bits
    const randB = rand & ((1n << 62n) - 1n); // 62 bits
    const hi = ms.toString(16).padStart(12, "0");
    const verA = (0x7000n | randA).toString(16).padStart(4, "0");
    const varB = ((0b10n << 62n) | randB).toString(16).padStart(16, "0");
    return `${hi.slice(0, 8)}-${hi.slice(8)}-${verA}-${varB.slice(0, 4)}-${varB.slice(4)}`;
  };
}

/** Process-wide UUIDv7 generator (monotonic within this process). */
export const uuidv7: () => string = createUuidV7();

export const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Unix milliseconds encoded in a UUIDv7. */
export function uuidV7Time(id: string): number {
  if (!UUID_V7_RE.test(id)) throw new RangeError(`Not a UUIDv7: ${id}`);
  return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

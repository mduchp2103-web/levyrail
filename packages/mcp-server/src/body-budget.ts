/**
 * How much of the callers' bodies the HTTP entry holds at once (docs/integrations/mcp-server.md,
 * "Bodies"). A body is read before the API has checked any key, so its bytes are counted while they
 * are here: per address (an IPv6 client by its /64), and for the whole process. The first
 * `SMALL_BODY_BYTES` of a body are not refused by the process's total, so a flood of large bodies
 * from many addresses does not refuse ordinary calls, which are a few kilobytes.
 */
import { addressBucket } from "./rate-limit.js";

/** The longest a whole body may take to arrive: as long as the API's own time for a request. */
export const BODY_TIMEOUT_MS = 10_000;
export const MAX_ADDRESS_BODY_BYTES = 8 * 1_048_576;
export const MAX_HELD_BODY_BYTES = 64 * 1_048_576;
export const SMALL_BODY_BYTES = 65_536;

export interface BodyHold {
  /** Counts `bytes` more of this body; `false` (nothing counted) when they do not fit. */
  take(bytes: number): boolean;
  /** Gives everything of this body back. */
  release(): void;
}

export interface BodyBudget {
  /** `address` is `null` when there is no usable one: only the total then applies. */
  open(address: string | null): BodyHold;
}

export function createBodyBudget(): BodyBudget {
  const byAddress = new Map<string, number>();
  let total = 0;
  return {
    open(address) {
      const bucket = address === null ? null : addressBucket(address);
      let mine = 0;
      const add = (bytes: number) => {
        mine += bytes;
        total += bytes;
        if (bucket === null) return;
        const left = (byAddress.get(bucket) ?? 0) + bytes;
        if (left > 0) byAddress.set(bucket, left);
        else byAddress.delete(bucket);
      };
      return {
        take(bytes) {
          const share = bucket === null ? 0 : (byAddress.get(bucket) ?? 0);
          if (bucket !== null && share + bytes > MAX_ADDRESS_BODY_BYTES) return false;
          if (mine + bytes > SMALL_BODY_BYTES && total + bytes > MAX_HELD_BODY_BYTES) return false;
          add(bytes);
          return true;
        },
        release() {
          add(-mine);
        },
      };
    },
  };
}

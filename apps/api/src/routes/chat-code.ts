// The one-time code that links a chat account to a user (docs/api-spec-v1.md §4.15; F2 spec §2.1):
// 10 characters of Crockford's base-32 alphabet, about 2^50. Only its HMAC under the server key
// (`LEVYRAIL_CHAT_CODE_KEY`) reaches the database; the dashboard route that makes a code and the
// webhook that redeems one compute it here, the same way.
import { createHmac, randomBytes } from "node:crypto";

export const CHAT_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CHAT_CODE_LENGTH = 10;
/** The least key the HMAC accepts, in bytes. */
export const CHAT_CODE_KEY_MIN_BYTES = 32;

/** A fresh code. 256 is a multiple of 32, so taking 5 bits of each random byte has no bias. */
export function newChatLinkCode(random: (n: number) => Uint8Array = randomBytes): string {
  const bytes = random(CHAT_CODE_LENGTH);
  if (bytes.length < CHAT_CODE_LENGTH) throw new RangeError("not enough random bytes");
  return Array.from(bytes.subarray(0, CHAT_CODE_LENGTH), (b) =>
    CHAT_CODE_ALPHABET.charAt(b & 31),
  ).join("");
}

/**
 * A code as a person typed it, spelled as the alphabet spells it (Crockford): case is ignored, `O`
 * reads as `0`, `I` and `L` as `1`, and hyphens and spaces are dropped. Anything else is kept, so a
 * character outside the alphabet still makes the code wrong.
 */
export function normalizeChatLinkCode(typed: string): string {
  return typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

/** Hex HMAC-SHA-256 of a code, as the database stores and compares it. */
export function chatCodeHmac(key: Uint8Array, code: string): string {
  if (key.length < CHAT_CODE_KEY_MIN_BYTES)
    throw new RangeError(`the chat code key needs at least ${CHAT_CODE_KEY_MIN_BYTES} bytes`);
  return createHmac("sha256", key).update(code, "utf8").digest("hex");
}

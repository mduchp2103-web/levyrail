import { createHmac, timingSafeEqual } from "node:crypto";

// What the provider's webhook must prove before anything else is read (spec §4, step 1). Both
// functions answer a boolean and never throw on bad input: a bad proof is a 401 with no row.

/** Constant time on equal-length digests, so neither the length nor the content leaks by timing. */
function sameSecret(a: string, b: string): boolean {
  const key = Buffer.from("levyrail-compare");
  const da = createHmac("sha256", key).update(a).digest();
  const db = createHmac("sha256", key).update(b).digest();
  return timingSafeEqual(da, db);
}

/**
 * Telegram: `X-Telegram-Bot-Api-Secret-Token` is a shared secret, not a signature: it proves the
 * sender but not freshness. A replay does nothing twice: a link code and a prompt each work once.
 */
export function verifyTelegramSecret(header: string | undefined, secret: string): boolean {
  if (secret === "" || header === undefined || header === "") return false;
  return sameSecret(header, secret);
}

export const SLACK_WINDOW_SECONDS = 300;

/**
 * Slack v0: `X-Slack-Signature` is `v0=` + hex HMAC-SHA256 of `v0:<timestamp>:<raw body>` with the
 * signing secret; the timestamp must be within five minutes of `nowSeconds` (either side).
 * `rawBody` is the bytes as received, never a re-serialised object.
 */
export function verifySlackSignature(input: {
  signingSecret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSeconds: number;
}): boolean {
  const { signingSecret, timestamp, signature, rawBody, nowSeconds } = input;
  if (signingSecret === "" || timestamp === undefined || signature === undefined) return false;
  if (!/^[0-9]{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > SLACK_WINDOW_SECONDS) return false;
  if (!/^v0=[0-9a-f]{64}$/.test(signature)) return false;
  const expected = `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
  return sameSecret(signature, expected);
}

/** For the tests' fake Slack and for nothing else in production: signs the way Slack does. */
export function signSlackBody(signingSecret: string, timestamp: string, rawBody: string): string {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
}

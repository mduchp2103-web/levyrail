import { createHmac, timingSafeEqual } from "node:crypto";

/** Standard Webhooks (symmetric, `v1`): headers and signing. */
export const WEBHOOK_ID = "webhook-id";
export const WEBHOOK_TIMESTAMP = "webhook-timestamp";
export const WEBHOOK_SIGNATURE = "webhook-signature";
const TOLERANCE_SECONDS = 5 * 60;

/** `whsec_` + base64 of 24-64 random bytes. Returns the HMAC key bytes. */
function secretKey(secret: string): Buffer {
  const b64 = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new RangeError("Webhook secret is not base64");
  const key = Buffer.from(b64, "base64");
  if (key.length < 24 || key.length > 64) {
    throw new RangeError("Webhook secret must be 24-64 bytes (Standard Webhooks)");
  }
  return key;
}

const sign = (key: Buffer, id: string, ts: number, payload: string): string =>
  createHmac("sha256", key)
    .update(`${id}.${String(ts)}.${payload}`, "utf8")
    .digest("base64");

export interface SignWebhookInput {
  readonly id: string;
  /** Unix seconds. */
  readonly timestamp: number;
  /** Exact bytes sent as the body. */
  readonly payload: string;
  /** Current secret first; older ones during key rotation. */
  readonly secrets: readonly string[];
}

export function signWebhook(input: SignWebhookInput): Record<string, string> {
  if (/[.\s]/.test(input.id) || input.id === "")
    throw new RangeError("webhook-id must not contain '.' or spaces");
  if (!Number.isSafeInteger(input.timestamp))
    throw new RangeError("timestamp must be integer seconds");
  if (input.secrets.length === 0) throw new RangeError("at least one secret is required");
  return {
    [WEBHOOK_ID]: input.id,
    [WEBHOOK_TIMESTAMP]: String(input.timestamp),
    [WEBHOOK_SIGNATURE]: input.secrets
      .map((s) => `v1,${sign(secretKey(s), input.id, input.timestamp, input.payload)}`)
      .join(" "),
  };
}

export type WebhookVerification =
  | { ok: true; id: string; timestamp: number }
  | {
      ok: false;
      reason:
        | "missing_headers"
        | "bad_timestamp"
        | "timestamp_out_of_tolerance"
        | "no_matching_signature";
    };

/**
 * Verifies a delivery against any of `secrets` (key rotation). Constant-time comparison;
 * the timestamp must be within 5 minutes of `now` (either direction).
 */
export function verifyWebhook(
  headers: Readonly<Record<string, string | undefined>>,
  payload: string,
  secrets: readonly string[],
  now: Date = new Date(),
  toleranceSeconds = TOLERANCE_SECONDS,
): WebhookVerification {
  const get = (n: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === n)?.[1];
  const id = get(WEBHOOK_ID);
  const tsRaw = get(WEBHOOK_TIMESTAMP);
  const sigs = get(WEBHOOK_SIGNATURE);
  if (id === undefined || tsRaw === undefined || sigs === undefined)
    return { ok: false, reason: "missing_headers" };
  if (!/^\d{1,12}$/.test(tsRaw)) return { ok: false, reason: "bad_timestamp" };
  const ts = Number(tsRaw);
  if (Math.abs(Math.floor(now.getTime() / 1000) - ts) > toleranceSeconds) {
    return { ok: false, reason: "timestamp_out_of_tolerance" };
  }
  const given = sigs
    .split(" ")
    .filter((s) => s.startsWith("v1,"))
    .map((s) => Buffer.from(s.slice(3), "base64"));
  for (const secret of secrets) {
    const expected = Buffer.from(sign(secretKey(secret), id, ts, payload), "base64");
    for (const g of given) {
      if (g.length === expected.length && timingSafeEqual(g, expected))
        return { ok: true, id, timestamp: ts };
    }
  }
  return { ok: false, reason: "no_matching_signature" };
}

import { createHmac } from "node:crypto";

export const SIGNATURE_HEADER = "X-Levyrail-Signature";
export const TIMESTAMP_HEADER = "X-Levyrail-Timestamp";
export const KEY_ID_HEADER = "X-Levyrail-Key-Id";

/**
 * HMAC-SHA256 over `<timestamp>.<body>` with the seller's secret, hex encoded.
 * The timestamp is Unix seconds; receivers reject it if it is more than 5 minutes off.
 */
export function signature(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac("sha256", secret)
    .update(`${String(timestamp)}.${body}`)
    .digest("hex")}`;
}

export interface SignedDelivery {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

export function signDelivery(
  secret: string,
  body: string,
  now: Date,
  keyId?: string,
): SignedDelivery {
  const timestamp = Math.floor(now.getTime() / 1000);
  return {
    body,
    headers: {
      "Content-Type": "application/json",
      [TIMESTAMP_HEADER]: String(timestamp),
      [SIGNATURE_HEADER]: signature(secret, timestamp, body),
      ...(keyId === undefined ? {} : { [KEY_ID_HEADER]: keyId }),
    },
  };
}

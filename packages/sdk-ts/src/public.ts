/**
 * The public receipt of a verified action (docs/api-spec-v1.md §6.6, issue #666). Whoever holds the
 * link reads it: no client and no key, and the request carries no credential at all. The id is
 * checked before anything is sent; the answer is the API's, unchanged (amounts stay decimal strings,
 * a pending cost stays pending). A `404` is the API's generic `not_found`, never retried: the SDK
 * cannot tell an id that was never public from one withdrawn or no longer eligible, by design.
 */
import type { components } from "./generated/openapi.js";
import { createSender, type SenderOptions } from "./send.js";
import { NO_CREDENTIAL } from "./transport.js";

export type PublicReceiptV1 = components["schemas"]["PublicReceiptV1"];
/** Everything of `ClientOptions` but the key (and the idempotency key, as a read makes none). */
export type PublicReceiptOptions = Omit<SenderOptions, "apiKey" | "newIdempotencyKey">;

/** 128 random bits in base64url, as the API mints them (packages/contracts `PublicId`). */
const PUBLIC_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;

/** `GET /public/receipts/{public_id}`, retried as every read is (spec §1.8). */
export async function getPublicReceipt(
  publicId: string,
  options: PublicReceiptOptions = {},
): Promise<PublicReceiptV1> {
  if (typeof publicId !== "string" || !PUBLIC_ID.test(publicId))
    throw new TypeError("a public_id is 22 characters of base64url");
  const { send } = createSender({ ...options, apiKey: NO_CREDENTIAL });
  return send<PublicReceiptV1>({ method: "GET", path: `/public/receipts/${publicId}` });
}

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

const senderFor = (publicId: string, options: PublicReceiptOptions) => {
  if (typeof publicId !== "string" || !PUBLIC_ID.test(publicId))
    throw new TypeError("a public_id is 22 characters of base64url");
  return createSender({ ...options, apiKey: NO_CREDENTIAL });
};

/** `GET /public/receipts/{public_id}`, retried as every read is (spec §1.8). */
export async function getPublicReceipt(
  publicId: string,
  options: PublicReceiptOptions = {},
): Promise<PublicReceiptV1> {
  const { send } = senderFor(publicId, options);
  return send<PublicReceiptV1>({ method: "GET", path: `/public/receipts/${publicId}` });
}

/**
 * The public receipt's evidence pack (spec §6.6i, ADR-034 §4; `planned`): the ZIP's bytes, at most
 * 25 MiB, with its public files only. No credential, as `getPublicReceipt`. Nothing in it is
 * checked here.
 */
export async function getPublicEvidencePack(
  publicId: string,
  options: PublicReceiptOptions = {},
): Promise<Uint8Array> {
  const { send } = senderFor(publicId, options);
  const path = `/public/receipts/${publicId}/evidence-pack`;
  return send<Uint8Array>({ method: "GET", path, file: "application/zip" });
}

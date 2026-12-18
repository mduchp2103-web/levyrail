import { WEBHOOK_BODY_MAX_BYTES, WebhookBody, WebhookReceiptUrl } from "@levyrail/contracts/api";

/** The types whose body names an action and carries the dashboard address of its receipt. */
const WITH_RECEIPT_URL = new Set([
  "action.approval_requested",
  "action.authorization",
  "action.execution",
  "action.verification",
  "action.verification_mismatch",
]);

/** `https://host[:port]`, lower case, no path, no trailing slash, no credentials, no space. */
const APP_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

/** Whether a value is an app origin the sender may build addresses from (AC-B2). */
export const isAppOrigin = (value: string): boolean => APP_ORIGIN.test(value);

/**
 * The body that is sent for a stored event (ADR-028 §2.3, AC-B1, AC-B2). The stored event holds
 * ids and states only; for the types of {@link WITH_RECEIPT_URL} the sender adds `receipt_url`,
 * the dashboard address of the action's receipt, built from the app origin of its configuration
 * (exactly `https://host[:port]`) and the action id. The result is checked against the strict contract
 * (`WebhookBody`: the allowlisted keys of its type, nothing else) and the 4 KiB bound, and the
 * JSON text is returned.
 *
 * It throws, and nothing is sent, when the origin is not set for a type that needs it, when the
 * address it makes is not an https address with no userinfo, query or fragment (`WebhookReceiptUrl`),
 * or when the stored event is not a body of v1: a wrong body is never sent. The caller closes the
 * delivery `retry`. The worker does not claim deliveries at all without a valid origin (so this is
 * the safety net for the origin, and the answer for a stored event that is not v1).
 */
export function webhookBodyText(event: Record<string, unknown>, appOrigin: string | null): string {
  const out: Record<string, unknown> = { ...event };
  // The address is never stored (§2.3): the one a stored event carries is replaced, not trusted,
  // and on a type that has none the strict body refuses it.
  if (typeof out["type"] === "string" && WITH_RECEIPT_URL.has(out["type"])) {
    if (appOrigin === null) throw new RangeError("the app origin is not set");
    // Exactly an origin: a path, a trailing slash, a space or http would make a wrong address, and a
    // wrong address is never sent.
    if (!isAppOrigin(appOrigin)) throw new RangeError("the app origin is not https://host");
    const actionId = out["action_id"];
    if (typeof actionId !== "string") throw new RangeError("the event has no action id");
    const url = `${appOrigin}/actions/${encodeURIComponent(actionId)}/receipt`;
    if (!WebhookReceiptUrl.safeParse(url).success)
      throw new RangeError("the receipt address is not an https address without userinfo");
    out["receipt_url"] = url;
  }
  const parsed = WebhookBody.safeParse(out);
  if (!parsed.success) throw new RangeError("the stored event is not a body of v1");
  const text = JSON.stringify(parsed.data);
  if (Buffer.byteLength(text, "utf8") > WEBHOOK_BODY_MAX_BYTES)
    throw new RangeError("the body is over 4 KiB");
  return text;
}

// ADR-028 §2.4 (docs/api-spec-v1.md §4.19): checks a webhook from Levyrail, as Standard Webhooks
// signs it. Web Crypto only (Node 20+, browsers, edge runtimes); no dependency. A verified webhook
// is a notification that Levyrail sent this body, never evidence of what happened to an action:
// read the action with your own key when you need its state (hard rule 6).

export const WEBHOOK_SCHEMA = "levyrail.webhook.v1";
/** A timestamp further than this from the receiver's clock is refused (ADR-028 §2.4). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** The fields every v1 body has; each type adds its own (spec §4.19). */
export interface WebhookEvent {
  readonly schema: typeof WEBHOOK_SCHEMA;
  /** Equal to the `webhook-id` header: drop a repeat by this id. */
  readonly id: string;
  readonly type: string;
  readonly occurred_at: string;
  readonly [field: string]: unknown;
}

export type WebhookCheck =
  | {
      readonly ok: true;
      readonly id: string;
      readonly timestamp: number;
      readonly event: WebhookEvent;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "missing_headers"
        | "bad_timestamp"
        | "timestamp_out_of_tolerance"
        | "no_matching_signature"
        | "bad_body";
    };

export interface VerifyWebhookOptions {
  /**
   * The endpoint's secrets, `whsec_` and base64. Give two while you move from an old endpoint to
   * its replacement: either one's signature is accepted.
   */
  readonly secrets: readonly string[];
  /** The receiver's clock (default: now). */
  readonly now?: Date;
  readonly toleranceSeconds?: number;
}

type Headers_ = Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

const header = (headers: Headers_, name: string): string | undefined => {
  if (typeof (headers as Headers).get === "function")
    return (headers as Headers).get(name) ?? undefined;
  for (const [k, v] of Object.entries(headers as Record<string, unknown>))
    if (k.toLowerCase() === name) return typeof v === "string" ? v : undefined;
  return undefined;
};

const fromBase64 = (s: string): Uint8Array<ArrayBuffer> | undefined => {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return undefined;
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** `whsec_` and the base64 of 24 to 64 bytes (Standard Webhooks). A bad secret is a setup error. */
const secretBytes = (secret: string): Uint8Array<ArrayBuffer> => {
  const key = fromBase64(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  if (key === undefined || key.length < 24 || key.length > 64)
    throw new RangeError("a webhook secret is `whsec_` and the base64 of 24 to 64 bytes");
  return key;
};

const subtle = (): SubtleCrypto => {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (s === undefined) throw new Error("Web Crypto is not available in this runtime");
  return s;
};

/**
 * Checks the three `webhook-*` headers against `body`, the exact bytes received (read the raw
 * body, not a re-serialised object). Accepts when the timestamp is within the tolerance of `now`
 * and one `v1` signature matches one of `secrets` (a constant-time check by Web Crypto), and the
 * body is a v1 event whose `id` is the `webhook-id`. Throws only for a malformed secret.
 *
 * Then drop a repeat by `id`: a retry keeps it, and two of your endpoints get the same id for one
 * event. Order events by `occurred_at`, never by arrival.
 */
export async function verifyWebhook(
  headers: Headers_,
  body: string | Uint8Array,
  options: VerifyWebhookOptions,
): Promise<WebhookCheck> {
  if (options.secrets.length === 0) throw new RangeError("at least one secret is required");
  const tolerance = options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
  if (!Number.isInteger(tolerance) || tolerance < 0)
    throw new RangeError("toleranceSeconds must be a whole number of seconds, 0 or more");
  const keys = options.secrets.map(secretBytes);
  const id = header(headers, "webhook-id");
  const tsText = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");
  if (id === undefined || tsText === undefined || signatures === undefined || id === "")
    return { ok: false, reason: "missing_headers" };
  if (!/^[0-9]{1,12}$/.test(tsText)) return { ok: false, reason: "bad_timestamp" };
  const timestamp = Number(tsText);
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - timestamp) > tolerance)
    return { ok: false, reason: "timestamp_out_of_tolerance" };

  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const prefix = new TextEncoder().encode(`${id}.${tsText}.`);
  const signed = new Uint8Array(prefix.length + bytes.length);
  signed.set(prefix);
  signed.set(bytes, prefix.length);
  const given = signatures
    .split(" ")
    .filter((s) => s.startsWith("v1,"))
    .map((s) => fromBase64(s.slice(3)))
    .filter((s): s is Uint8Array<ArrayBuffer> => s !== undefined && s.length === 32);
  let matched = false;
  for (const raw of keys) {
    const key = await subtle().importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    for (const g of given) if (await subtle().verify("HMAC", key, g, signed)) matched = true;
  }
  if (!matched) return { ok: false, reason: "no_matching_signature" };

  // (a byte order mark is kept, so JSON.parse refuses it, as Python's json does)
  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return { ok: false, reason: "bad_body" };
  }
  if (
    typeof event !== "object" ||
    event === null ||
    Array.isArray(event) ||
    (event as Record<string, unknown>)["schema"] !== WEBHOOK_SCHEMA ||
    (event as Record<string, unknown>)["id"] !== id ||
    typeof (event as Record<string, unknown>)["type"] !== "string" ||
    typeof (event as Record<string, unknown>)["occurred_at"] !== "string"
  )
    return { ok: false, reason: "bad_body" };
  return { ok: true, id, timestamp, event: event as WebhookEvent };
}

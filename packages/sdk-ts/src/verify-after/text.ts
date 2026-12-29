/**
 * What the model reads, and the small values a call is built from (docs/adr/ADR-033 §2.3 to §2.5).
 *
 * The wording is fixed here, one template per verdict and per `NOT_CHECKED` reason, so that every
 * framework says the same. The Python core (`levyrail.verify_after`) gives the same strings: both
 * read the cases of `sdks/python/tests/data/verify-after-lines.json`. Nothing here holds customer
 * content: a line carries the type, the verdict, a phrase from a closed table and the verification
 * id, and a code that the server sends is shown only if it has the shape of a code. No Node global:
 * the hash is WebCrypto, so this runs on edge runtimes.
 */
import { canonicalBytes } from "../receipt/canonicalize.js";

/** ADR-032 §3.3: the five verdicts the server writes. */
export const VERDICTS = ["VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** ADR-033 §2.3: the reasons a call has no verdict. The table is closed. */
export const NOT_CHECKED_REASONS = [
  "tool_failed",
  "map_error",
  "levyrail_unavailable",
  "unauthorized",
  "rejected",
  "quota_exceeded",
  "rate_limited",
] as const;
export type NotCheckedReason = (typeof NOT_CHECKED_REASONS)[number];

/** One call's state: a verdict, `READING` or `NOT_CHECKED` (ADR-033 §2.3). */
export interface Outcome {
  readonly state: Verdict | "READING" | "NOT_CHECKED";
  readonly verification_id?: string | null;
  /** The judge's code that decided, as the server sent it. */
  readonly code?: string | null;
  /** The first failing check of a `MISMATCH`. */
  readonly failed?: string | null;
  /** Of `NOT_CHECKED`: one of `NOT_CHECKED_REASONS`. */
  readonly reason?: NotCheckedReason | null;
  /** Of `NOT_CHECKED` / `rejected`: the HTTP status of the refusal. */
  readonly status?: number | null;
  /** Of `NOT_CHECKED` / `rejected`: what is wrong with the request, when the API named it by a word. */
  readonly detail?: string | null;
}

const SAME = "the connected account cannot see the object at the source";
/** ADR-032 §3.3, the codes a judge gives, in words. Any other code is named, never explained. */
const PHRASES: Readonly<Record<string, string>> = {
  // MISMATCH: the first failing check
  title: "the title differs at the source",
  status: "the status differs at the source",
  text: "the text differs at the source",
  properties: "the properties differ at the source",
  wrong_parent: "the parent differs at the source",
  author: "the author differs at the source",
  amount: "the amount differs at the source",
  currency: "the currency differs at the source",
  // NOT_FOUND
  item_not_found: SAME,
  page_not_found: SAME,
  reported_not_in_channel: SAME,
  reported_not_in_payment: SAME,
  // PENDING
  pending: "the source has not settled it yet",
  not_published: "it is not published yet",
  provider_unavailable: "the source was not available to read",
  // UNVERIFIABLE
  object_older_than_token: "the object was made before this call",
  same_second_as_token: "the object's time cannot be told apart from the call's",
  ambiguous: "more than one object matches",
  read_truncated: "the read was cut short",
  list_truncated: "the list read was cut short",
  reported_missing: "the reported object is missing",
  malformed: "the source's answer could not be read",
  invalid_plan: "the check could not be planned",
  account_mismatch: "the account does not match",
  scope_missing: "the connected account lacks read access",
  no_unpublish_event: "the source gives no event for this check",
  no_credential: "no connected account could read it",
  read_failed: "the read failed",
  credential_can_write: "the connected account can write, so Levyrail did not read with it",
  payload_gone: "the claim was no longer stored",
};

const REASON_PHRASES: Readonly<Record<string, string>> = {
  tool_failed: "the tool failed, so there is nothing to check",
  map_error: "the check could not be built from the tool's arguments",
  levyrail_unavailable: "Levyrail could not be reached",
  unauthorized: "the Levyrail key was refused",
  quota_exceeded: "the verification quota is spent",
  rate_limited: "too many requests were sent, so Levyrail did not check it yet",
};

const FIX_MISMATCH = "Correct it with an update tool, or report it as not done.";
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const ID = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;
const TRACE = /^[0-9a-f]{32}$/;
const own = (table: Readonly<Record<string, string>>, k: unknown): k is string =>
  typeof k === "string" && Object.hasOwn(table, k);

/** A code from the server, only if it has the shape of one: a line echoes nothing else. */
export const safeCode = (value: unknown): string | null =>
  typeof value === "string" && CODE.test(value) ? value : null;

/** The API's word for a fault, letters and underscores only (as `errors.ts`): no key has this shape. */
const WORD = /^[a-z]{1,20}(?:_[a-z]{1,20}){0,5}$/;
export const safeWord = (value: unknown): string | null =>
  typeof value === "string" && WORD.test(value) ? value : null;

export const safeId = (value: unknown): string | null =>
  typeof value === "string" && ID.test(value) ? value : null;

/** The code in words. A code that is not in the table is named, never explained. */
export function phrase(code: unknown): string {
  if (own(PHRASES, code)) return PHRASES[code] as string;
  const shown = safeCode(code);
  return shown === null
    ? "the source did not confirm it"
    : `the source did not confirm it (\`${shown}\`)`;
}

function reasonPhrase(o: Outcome): string {
  if (o.reason === "rejected") {
    const code = safeCode(o.code);
    const status = o.status;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599)
      return "Levyrail refused the check";
    if (code === null) return `Levyrail refused the check (${String(status)})`;
    const why = safeWord(o.detail);
    return `Levyrail refused the check (${String(status)} ${code}${why === null ? "" : `: ${why}`})`;
  }
  return own(REASON_PHRASES, o.reason)
    ? (REASON_PHRASES[o.reason] as string)
    : "the outcome is not confirmed";
}

function detail(o: Outcome): string {
  if (o.state === "READING") return "the read has not ended";
  if (o.state === "NOT_CHECKED") return reasonPhrase(o);
  // as the Python core: a MISMATCH's `failed`, when it is set at all, is the one phrased
  const failed = o.state === "MISMATCH" && Boolean(o.failed);
  return phrase(failed ? o.failed : o.code);
}

/** A tool name or type as the developer wrote it: printable ASCII, no backtick, one line. */
export function cleanName(value: unknown): string {
  return Array.from(String(value), (c) => {
    const n = c.codePointAt(0) ?? 0;
    return n >= 0x20 && n <= 0x7e && c !== "`" ? c : "?";
  })
    .slice(0, 128)
    .join("");
}

const notConfirmedTail = (tool: string): string =>
  `Do not call \`${cleanName(tool)}\` again for this. Report it as not confirmed.`;

const isVerdict = (s: string): s is Verdict => (VERDICTS as readonly string[]).includes(s);

/** The line added to a mapped tool's result (ADR-033 §2.5). It never invites a repeat. */
export function line(tool: string, type: string, o: Outcome): string {
  const t = cleanName(type);
  if (o.state === "VERIFIED")
    return `[levyrail] VERIFIED ${t} (verification ${safeId(o.verification_id) ?? "unknown"}).`;
  if (o.state === "MISMATCH") return `[levyrail] MISMATCH ${t}: ${detail(o)}. ${FIX_MISMATCH}`;
  const head = isVerdict(o.state) ? o.state : "NOT CONFIRMED";
  return `[levyrail] ${head} ${t}: ${detail(o)}. ${notConfirmedTail(tool)}`;
}

/** The gate's sentence for one call that did not pass (ADR-033 §2.4). */
export function gateMessage(tool: string, o: Outcome): string {
  const name = cleanName(tool);
  if (o.state === "MISMATCH") {
    const check = safeCode(o.failed) ?? safeCode(o.code) ?? "unknown";
    return `\`${name}\` wrote something that differs at the source (\`${check}\`). ${FIX_MISMATCH}`;
  }
  return `\`${name}\`: the outcome is not confirmed. ${notConfirmedTail(tool)}`;
}

/** `since`: the time minus the margin, RFC 3339 UTC, three fraction digits (ADR-032 §3.2). */
export const sinceString = (nowMs: number, marginMs: number): string =>
  new Date(Math.floor(nowMs - marginMs)).toISOString();

/** The next attempt after `same_second_as_token` (ADR-033 §2.4): one more second back. */
export function earlierByOneSecond(since: string): string {
  // strict, as the Python core's strptime: only the form `sinceString` writes, a real date
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(since) ? Date.parse(since) : NaN;
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== since)
    throw new RangeError("since must be RFC 3339 UTC with three fraction digits");
  return new Date(ms - 1000).toISOString();
}

const hex = (b: ArrayBuffer): string =>
  Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * `lr-va-` and the sha256 of the JCS of `[runId, callId, attempt, since]` (ADR-033 §2.3). It hashes
 * `since` as well, so a thread id that a framework reuses, or a process that starts again at
 * attempt 1, never sends the same key with another body.
 */
export async function idempotencyKey(
  runId: string,
  callId: string,
  attempt: number,
  since: string,
): Promise<string> {
  const bytes = canonicalBytes([runId, callId, attempt, since]);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return `lr-va-${hex(digest)}`;
}

/**
 * The framework's tool-call id when it is 1 to 255 visible ASCII characters (`!` to `~`), else a
 * random UUID. It is sent as `external.action_id`, which the contract's `AsciiId` bounds the same
 * way: an id with a space would be refused (400) and the call never verified (finding T11).
 */
export function callIdFor(frameworkId: unknown): string {
  return typeof frameworkId === "string" && /^[\x21-\x7e]{1,255}$/.test(frameworkId)
    ? frameworkId
    : globalThis.crypto.randomUUID();
}

/** The framework's trace id when it is a W3C trace id (32 lower-case hex, not all zero). */
export const traceIdFor = (value: unknown): string | null =>
  typeof value === "string" && TRACE.test(value) && value !== "0".repeat(32) ? value : null;

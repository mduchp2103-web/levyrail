// The comparison of a signed payload with the receipt a reader is shown (ADR-018 §6 "Against a
// shown receipt", amended by #1388). It reads only the fields listed there, from either receipt
// shape, and names every field that differs. Off-line and pure: no network, no clock.
import { SIGNED_RECEIPT_V2, type SignedCheck, type SignedReceiptPayload } from "./payload.js";

const PRIVATE = "levyrail.receipt.v1";
const PUBLIC = "levyrail.public_receipt.v1";

/** The fields `compareReceipt` reads, by the payload's names. */
export type ComparedField =
  | "schema"
  | "action_id"
  | "type"
  | "snapshot.hash"
  /**
   * When the signed payload has no `target`, a shown host is unsigned (a generic action's host is
   * not compared): a UI renders a host as signed only from `verdict.payload.target`.
   */
  | "target.host"
  | "undoes"
  | "execution.status"
  | "execution.closed_at"
  | "verification.status"
  | "verification.evidence_level"
  | "verification.checks"
  | "receipt_version";

export type Comparison =
  | { readonly result: "match" }
  | { readonly result: "payload_mismatch"; readonly fields: readonly ComparedField[] };

export interface CompareOptions {
  /**
   * Compare only what no later version can change (ADR-018 §6 step 4, `unsigned_reason` set):
   * `action_id`, `type`, `snapshot.hash`, `target.host`, `undoes`, and, under a final signed
   * execution status (`SUCCEEDED`, `FAILED`), the execution status and `closed_at` where the
   * receipt shows them.
   */
  readonly fixedOnly?: boolean;
}

type Loose = Record<string, unknown>;
const obj = (x: unknown): Loose | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Loose) : null;
const at = (x: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((v, k) => {
    const o = obj(v);
    return o !== null && Object.hasOwn(o, k) ? o[k] : undefined;
  }, x);

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;
/**
 * An RFC 3339 time as an instant in whole milliseconds, the digits after them dropped (the signer
 * truncates, never rounds: migration 0116), or `null` when it is not one. A date or time that does
 * not exist (30 February, hour 24, year 0, a second 60) is `null`, never moved to another day.
 * Years 0001-0099 are read as written (`Date.UTC` alone would read them as 1900-1999).
 */
export const instantMs = (t: unknown): number | null => {
  if (typeof t !== "string") return null;
  const m = RFC3339.exec(t);
  if (m === null) return null;
  const n = (k: number): number => Number(m[k] ?? "0");
  const [year, month, day, hour, minute, second] = [n(1), n(2), n(3), n(4), n(5), n(6)];
  const ms = Number((m[7] ?? "").padEnd(3, "0").slice(0, 3));
  if (year < 1 || hour > 23 || minute > 59 || second > 59) return null;
  // setUTCFullYear keeps the year as written, where Date.UTC moves 0-99 to 1900-1999
  const back = new Date(0);
  back.setUTCFullYear(year, month - 1, day);
  back.setUTCHours(hour, minute, second, ms);
  const local = back.getTime();
  // the components must come back unchanged: no overflow into the next day or month
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day
  )
    return null;
  if (m[8] === "Z") return local;
  const [offH, offM] = [n(10), n(11)];
  if (offH > 23 || offM > 59) return null;
  const offset = (offH * 60 + offM) * 60_000;
  return m[9] === "+" ? local - offset : local + offset;
};
const sameInstant = (a: unknown, b: unknown): boolean => {
  if (a === null || b === null) return a === b;
  const x = instantMs(a);
  return x !== null && x === instantMs(b);
};

/**
 * Both absent is equal; present on one side only, or different, is not (ADR-018 §6), with one
 * exception decided from the verified payload alone: a payload with no `target` whose type is not
 * `cms.publish_post` is a generic action, which signs no host (ADR-018a §2.5) while its receipts
 * may show the customer's own host (spec §6.6), so that shown host is unsigned and not compared.
 * A `cms.publish_post` payload without `target` needs no host shown: an honest receipt shows the
 * signer's value, so a shown host there is a mismatch.
 */
const sameHost = (payload: SignedReceiptPayload, shown: unknown): boolean => {
  const signed = payload.target?.host;
  if (signed !== undefined) return shown === signed;
  return shown === undefined || payload.type !== "cms.publish_post";
};

/**
 * `undoes` (ADR-020 §3.6) is in a `levyrail.signed_receipt.v2` payload only. Both absent is equal;
 * the receipt's `null` (an action that undoes nothing) counts as absent. Present on one side only,
 * or different, is a mismatch.
 */
const sameUndoes = (signed: string | undefined, shown: unknown): boolean =>
  signed === undefined ? shown === undefined || shown === null : shown === signed;

/**
 * The host a receipt shows for `target.host`: the public receipt's `target.host`, and the private
 * receipt's `target.host` of a `cms_post` (ADR-018a §2.5). A generic target's `host` is the
 * customer's own and is never a signed host, so it counts as absent.
 */
const shownHost = (receipt: unknown, isPublic: boolean): unknown => {
  if (isPublic) return at(receipt, "target", "host");
  return at(receipt, "target", "kind") === "cms_post" ? at(receipt, "target", "host") : undefined;
};

const checkKey = (check: unknown, result: unknown, checkedAt: unknown): string | null => {
  const ms = instantMs(checkedAt);
  if (typeof check !== "string" || typeof result !== "string" || ms === null) return null;
  return JSON.stringify([check, result, ms]);
};
const signedKeys = (checks: readonly SignedCheck[]): string[] =>
  checks.map((c) => checkKey(c.check, c.result, c.checked_at) ?? "");

/**
 * The private receipt's checks are its verification results, as an exact set: the same entries,
 * each as many times (a payload keeps two equal checks, so this is a multiset compare).
 */
const privateChecksMatch = (receipt: unknown, checks: readonly SignedCheck[]): boolean => {
  const results = at(receipt, "verification", "results");
  if (!Array.isArray(results)) return false;
  const shown = results.map((r) => checkKey(at(r, "check"), at(r, "result"), at(r, "checked_at")));
  if (shown.includes(null)) return false;
  const want = signedKeys(checks);
  if (shown.length !== want.length) return false;
  const [x, y] = [[...(shown as string[])].sort(), [...want].sort()];
  return x.every((k, i) => k === y[i]);
};

/** Each passing check the public receipt shows must be in the payload; the payload may hold more. */
const publicChecksMatch = (receipt: unknown, checks: readonly SignedCheck[]): boolean => {
  const shown = at(receipt, "verification", "checks");
  // A public receipt shows at least one passing check (spec §6.6): a page with no list, or an empty
  // one, names no check the signature covers (F4-13).
  if (!Array.isArray(shown) || shown.length === 0) return false;
  const want = new Set(signedKeys(checks));
  return shown.every((c) => {
    const k = checkKey(at(c, "check"), at(c, "result"), at(c, "checked_at"));
    return k !== null && want.has(k);
  });
};

/**
 * Compares a signed payload with a receipt as shown (ADR-018 §6), the private receipt
 * (`levyrail.receipt.v1`) or the public one (`levyrail.public_receipt.v1`). Times are compared as
 * instants at millisecond precision. A receipt of another shape is a mismatch on `schema`.
 */
export const compareReceipt = (
  payload: SignedReceiptPayload,
  receipt: unknown,
  options?: CompareOptions | null,
): Comparison => {
  const schema = at(receipt, "schema");
  if (schema !== PRIVATE && schema !== PUBLIC)
    return { result: "payload_mismatch", fields: ["schema"] };
  const isPublic = schema === PUBLIC;
  const fields: ComparedField[] = [];
  const differ = (field: ComparedField, same: boolean) => {
    if (!same) fields.push(field);
  };
  differ("action_id", at(receipt, "action_id") === payload.action_id);
  differ("type", at(receipt, "type") === payload.type);
  differ("snapshot.hash", at(receipt, "snapshot", "hash") === payload.snapshot.hash);
  differ("target.host", sameHost(payload, shownHost(receipt, isPublic)));
  // ADR-018 §6 step 4 predates `undoes` and does not list it; it is set when the action is
  // created and never changed (ADR-020 §2.1), so it is compared in both modes, like `type`.
  const undoes = payload.schema === SIGNED_RECEIPT_V2 ? payload.undoes : undefined;
  differ("undoes", sameUndoes(undoes, at(receipt, "undoes")));

  const execution = at(receipt, "execution");
  const shownLevel = at(receipt, "verification", "evidence_level");
  // A public receipt shows its statuses for a managed `cms.publish_post` (spec §6.6); a private
  // receipt always shows both.
  const cmsPost = at(receipt, "type") === "cms.publish_post";
  // A connector receipt (it shows `provider` or `evidence_level`, ADR-037 §3) shows its
  // verification status, and its execution only once the action finished: the verification status
  // must be there (ADR-018 §6, amended for F4-13), the execution is compared when shown.
  const connector = isPublic && (at(receipt, "provider") !== undefined || shownLevel !== undefined);
  const showsExecution = !isPublic || cmsPost || execution !== undefined;
  const final = payload.execution.status === "SUCCEEDED" || payload.execution.status === "FAILED";
  if (showsExecution && (options?.fixedOnly !== true || final)) {
    differ("execution.status", at(execution, "status") === payload.execution.status);
    differ(
      "execution.closed_at",
      sameInstant(at(execution, "closed_at") ?? null, payload.execution.closed_at),
    );
  }
  if (options?.fixedOnly !== true) {
    const v = payload.verification;
    const status = at(receipt, "verification", "status");
    // A signed status that is not VERIFIED must be shown (R6PY-1, ADR-018 §6): otherwise a page
    // that drops `provider`, the level and the status together would match a signed FAILED,
    // UNKNOWN or NOT_CHECKED on its passing checks alone. The API publishes a public receipt only
    // for a VERIFIED action, so no honest page changes.
    const showsStatus =
      !isPublic || cmsPost || connector || v.status !== "VERIFIED" || status !== undefined;
    if (showsStatus) differ("verification.status", status === v.status);
    // The private receipt shows the level at its top; the public one inside `verification`, and
    // only on a connector receipt: whenever it is shown, it is compared (F4-13).
    if (!isPublic)
      differ("verification.evidence_level", at(receipt, "evidence_level") === v.evidence_level);
    else if (shownLevel !== undefined)
      differ("verification.evidence_level", shownLevel === v.evidence_level);
    differ(
      "verification.checks",
      isPublic ? publicChecksMatch(receipt, v.checks) : privateChecksMatch(receipt, v.checks),
    );
    const version = at(receipt, "receipt_version");
    if (version !== undefined) differ("receipt_version", version === payload.receipt_version);
  }
  return fields.length === 0 ? { result: "match" } : { result: "payload_mismatch", fields };
};

// The receipt-level verdict (ADR-018 §6 "The receipt-level verdict", amended by #1388): every entry
// of `signatures[]` is verified, the newest signed version decides, and its payload is compared
// with what the receipt shows. Off-line: the JWKS is an argument. A receipt or JWKS out of form
// gives a result, never an exception; only a runtime without Web Crypto Ed25519 throws (as
// `verifyReceipt`).
import { canonicalBytes } from "./canonicalize.js";
import { type ComparedField, compareReceipt } from "./compare.js";
import type { SignedReceiptPayload } from "./payload.js";
import {
  type AnchoredSignatureResult,
  anchoredBeforeOf,
  frozenInputs,
  type ReceiptAnchorsVerdict,
} from "../anchor/receipt-anchors.js";
import { type VerifyOptions, verifyReceipt } from "./verify.js";

export type ReceiptResult =
  "unsigned" | AnchoredSignatureResult | "payload_mismatch" | "older_version_signed";

/** A result whose payload is the signed one for the compare of step 4. */
export type SignedResult = "valid" | "valid_key_retired" | "key_revoked_anchored_before";

export interface VerdictOptions extends VerifyOptions {
  /**
   * The result of `verifyReceiptAnchors` for this same receipt and JWKS object: with it, a
   * revoked key's signature whose payload was anchored before the key's `untrusted_from` is
   * `key_revoked_anchored_before` (ADR-023 §4.3). Without it, that signature stays `key_revoked`.
   */
  readonly anchors?: ReceiptAnchorsVerdict;
}

export interface ReceiptVerdict {
  /**
   * The verdict. `valid` and `valid_key_retired` cover only the fields `compareReceipt` reads
   * (`ComparedField`): a UI must not present anything else the receipt shows (cost, approval, the
   * evidence link, extra fields of a check) as signed. When the signed payload has no `target`, a
   * host the receipt shows is unsigned: render a host as signed only from `payload.target`.
   */
  readonly result: ReceiptResult;
  /**
   * The receipt version that decided; `null` for `unsigned`. Outside `valid`,
   * `valid_key_retired`, `older_version_signed` and `payload_mismatch` it is the entry's unsigned
   * `receipt_version` label, which no signature covers.
   */
  readonly receipt_version: number | null;
  /**
   * The receipt's `unsigned_reason` when it is a string, else `null` (absent, `null` or another
   * type), shown beside the result. Any value but `null` or absent, the empty string `""` and a
   * non-string included, means the content shown is not the signed one (ADR-018 §6 step 4: "any
   * other value"), so only the fixed fields are compared; `""` comes back here as `""`.
   */
  readonly unsigned_reason: string | null;
  /**
   * For `older_version_signed` and `payload_mismatch`: the deciding version's own result
   * (`valid` or `valid_key_retired`).
   */
  readonly signed_result?: SignedResult;
  /**
   * For `valid`, `valid_key_retired`, `key_revoked_anchored_before` and `older_version_signed`:
   * the signed payload. Under `key_revoked_anchored_before` the key is revoked: show the result's
   * own text (ADR-023 §4.3), never "valid".
   */
  readonly payload?: SignedReceiptPayload;
  /** For `payload_mismatch`: the fields that differ. */
  readonly fields?: readonly ComparedField[];
  /**
   * The `kid` of the entry whose result decided, when it has one. It is the entry's label (equal to
   * the JWS header's `kid`, step 2); outside `valid`, `valid_key_retired`, `older_version_signed`
   * and `payload_mismatch` no signature covers it.
   */
  readonly kid?: string | null;
  /**
   * Always set on `valid`, `valid_key_retired` and `key_revoked_anchored_before`, never on another
   * result: `true` when a version
   * older than the deciding one has `key_revoked` or `key_revoked_anchored_before` as its best
   * result (step 3 order). ADR-018 §7,
   * "an older version, only `key_revoked`, newer one valid": "the newer version's verdict, and
   * 'an earlier version's signature used a revoked key'".
   */
  readonly earlier_revoked?: boolean;
}

/** ADR-018 §6 step 3: the best result of a version wins, in this order. */
const ORDER: readonly AnchoredSignatureResult[] = [
  "valid",
  "valid_key_retired",
  "key_revoked_anchored_before",
  "key_revoked",
  "unknown_kid",
  "invalid_signature",
  "malformed",
  "wrong_issuer",
];
/** `invalid_signature`, `malformed` and `wrong_issuer` are equal: the first in the list stands. */
const rank = (r: AnchoredSignatureResult): number => Math.min(ORDER.indexOf(r), 5);

type Loose = Record<string, unknown>;
const obj = (x: unknown): Loose | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Loose) : null;

interface Checked {
  readonly version: number;
  readonly result: AnchoredSignatureResult;
  readonly kid: string | null;
  readonly payload?: SignedReceiptPayload;
}

/** The best result of a version's entries (step 3); `xs` is never empty. */
const bestOf = (xs: readonly Checked[]): Checked =>
  xs.reduce((a, b) => (rank(b.result) < rank(a.result) ? b : a));

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The verdict for a whole receipt (ADR-018 §6): `unsigned` when `signatures` is empty or absent;
 * otherwise the newest signed version's best result, then compared with the receipt. With
 * `unsigned_reason` null or absent, the full `compareReceipt`; with any other value, only the
 * fields no later version can change, and `older_version_signed` when they match.
 */
export const verifyReceiptSignatures = async (
  receipt: unknown,
  jwks: unknown,
  options?: VerdictOptions | null,
): Promise<ReceiptVerdict> => {
  const verifyOptions =
    options?.expectedIssuer === undefined ? null : { expectedIssuer: options.expectedIssuer };
  // one private copy at entry, which the whole verdict reads: the caller's objects changing while
  // it awaits cannot reach it (Codex CX15-1664). A receipt that cannot be copied (a function, a
  // proxy) is out of form; a JWKS that cannot be copied gives no key.
  let receiptCopied = true;
  let r: unknown;
  try {
    r = structuredClone(receipt);
  } catch {
    receiptCopied = false;
  }
  let j: unknown;
  let jwksCopied = true;
  try {
    j = structuredClone(jwks);
  } catch {
    jwksCopied = false;
  }
  // the raise holds only if the copy is what `verifyReceiptAnchors` read for this receipt and JWKS
  const inputs = frozenInputs(r, j);
  const raised =
    options?.anchors === undefined
      ? []
      : anchoredBeforeOf(options.anchors, receipt, jwks, options.expectedIssuer ?? null, {
          ...inputs,
          complete: inputs.complete && receiptCopied && jwksCopied,
        });
  if (!receiptCopied) return { result: "malformed", receipt_version: null, unsigned_reason: null };
  return verdictWith(r, j, verifyOptions, raised);
};

/**
 * The verdict with `raised[i]` saying whether entry `i` of `signatures[]` was anchored before its
 * key's `untrusted_from`. Not exported from the package: the shared vectors give `raised` as the
 * on-chain result (ADR-018 §9 item 4); a caller passes `verifyReceiptAnchors`'s result instead.
 */
export const verdictWith = async (
  receipt: unknown,
  jwks: unknown,
  options: VerifyOptions | null,
  raised: readonly boolean[],
): Promise<ReceiptVerdict> => {
  const r = obj(receipt);
  const own = (k: string): unknown => (r !== null && Object.hasOwn(r, k) ? r[k] : undefined);
  const rawReason = own("unsigned_reason");
  const reason = typeof rawReason === "string" ? rawReason : null;
  // any value but null or absent means the content shown is not the signed one (step 4)
  const fixedOnly = rawReason !== null && rawReason !== undefined;
  const entries = own("signatures");
  if (entries === undefined || (Array.isArray(entries) && entries.length === 0))
    return { result: "unsigned", receipt_version: null, unsigned_reason: reason };
  const malformedAll: ReceiptVerdict = {
    result: "malformed",
    receipt_version: null,
    unsigned_reason: reason,
  };
  if (!Array.isArray(entries) || entries.length > 1000) return malformedAll;

  const checked: Checked[] = [];
  for (const [i, raw] of entries.entries()) {
    const e = obj(raw);
    const field = (k: string): unknown => (e !== null && Object.hasOwn(e, k) ? e[k] : undefined);
    const label = field("receipt_version");
    if (e === null || !Number.isSafeInteger(label) || (label as number) < 1) return malformedAll;
    const version = label as number;
    const v = await verifyReceipt(
      typeof field("jws") === "string" ? (field("jws") as string) : "",
      jwks,
      options,
    );
    const said = v.payload ?? v.untrusted_payload;
    // step 2: the labels must be the JWS's own, and the payload the receipt's action
    const labelsDiffer =
      field("kid") !== v.kid ||
      (said !== undefined &&
        (said.receipt_version !== version || said.action_id !== own("action_id")));
    // ADR-023 §4.3: a revoked key's signature anchored before the key was at risk
    const before = !labelsDiffer && v.result === "key_revoked" && raised[i] === true;
    const result: AnchoredSignatureResult = labelsDiffer
      ? "malformed"
      : before
        ? "key_revoked_anchored_before"
        : v.result;
    const payload = labelsDiffer ? undefined : before ? v.untrusted_payload : v.payload;
    checked.push(
      payload === undefined
        ? { version, result, kid: v.kid }
        : { version, result, kid: v.kid, payload },
    );
  }

  // step 3: the newest version decides; within it the best result wins. An entry is grouped by
  // its label, which step 2 made equal to its payload's `receipt_version` wherever one is readable.
  const newest = Math.max(...checked.map((c) => c.version));
  const mine = checked.filter((c) => c.version === newest);
  const best = bestOf(mine);
  const base = { receipt_version: newest, unsigned_reason: reason, kid: best.kid };
  const signed = mine.filter((c) => c.payload !== undefined);
  const first = signed[0]?.payload;
  if (first === undefined) return { ...base, result: best.result };
  // every entry counted as valid in one version carries byte-identical payloads
  const bytes = canonicalBytes(first);
  if (!signed.every((c) => c.payload !== undefined && sameBytes(canonicalBytes(c.payload), bytes)))
    return { ...base, result: "malformed" };
  const result = best.result as SignedResult;

  // step 4: compare with the receipt shown
  const comparison = compareReceipt(first, receipt, { fixedOnly });
  if (comparison.result === "payload_mismatch")
    return {
      ...base,
      result: "payload_mismatch",
      signed_result: result,
      fields: comparison.fields,
    };
  if (fixedOnly)
    return { ...base, result: "older_version_signed", signed_result: result, payload: first };
  const older = new Set(checked.filter((c) => c.version < newest).map((c) => c.version));
  const earlier_revoked = [...older].some((n) =>
    ["key_revoked", "key_revoked_anchored_before"].includes(
      bestOf(checked.filter((c) => c.version === n)).result,
    ),
  );
  return { ...base, result, payload: first, earlier_revoked };
};

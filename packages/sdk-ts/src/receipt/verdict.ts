// The receipt-level verdict (ADR-018 §6 "The receipt-level verdict", amended by #1388): every entry
// of `signatures[]` is verified, the newest signed version decides, and its payload is compared
// with what the receipt shows. Off-line: the JWKS is an argument. A receipt or JWKS out of form
// gives a result, never an exception; only a runtime without Web Crypto Ed25519 throws (as
// `verifyReceipt`).
import { canonicalBytes } from "./canonicalize.js";
import { type ComparedField, compareReceipt } from "./compare.js";
import type { SignedReceiptPayload } from "./payload.js";
import { type SignatureResult, type VerifyOptions, verifyReceipt } from "./verify.js";

export type ReceiptResult =
  "unsigned" | SignatureResult | "payload_mismatch" | "older_version_signed";

export interface ReceiptVerdict {
  readonly result: ReceiptResult;
  /** The receipt version that decided; `null` for `unsigned`. */
  readonly receipt_version: number | null;
  /** The receipt's `unsigned_reason` (`null` when absent), shown beside the result. */
  readonly unsigned_reason: string | null;
  /**
   * For `older_version_signed` and `payload_mismatch`: the deciding version's own result
   * (`valid` or `valid_key_retired`).
   */
  readonly signed_result?: "valid" | "valid_key_retired";
  /** For `valid`, `valid_key_retired` and `older_version_signed`: the signed payload. */
  readonly payload?: SignedReceiptPayload;
  /** For `payload_mismatch`: the fields that differ. */
  readonly fields?: readonly ComparedField[];
  /** The `kid` of the entry whose result decided, when it has one. */
  readonly kid?: string | null;
}

/** ADR-018 §6 step 3: the best result of a version wins, in this order. */
const ORDER: readonly SignatureResult[] = [
  "valid",
  "valid_key_retired",
  "key_revoked",
  "unknown_kid",
  "invalid_signature",
  "malformed",
  "wrong_issuer",
];
/** `invalid_signature`, `malformed` and `wrong_issuer` are equal: the first in the list stands. */
const rank = (r: SignatureResult): number => Math.min(ORDER.indexOf(r), 4);

type Loose = Record<string, unknown>;
const obj = (x: unknown): Loose | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Loose) : null;

interface Checked {
  readonly version: number;
  readonly result: SignatureResult;
  readonly kid: string | null;
  readonly payload?: SignedReceiptPayload;
}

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
  options?: VerifyOptions | null,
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
  for (const raw of entries) {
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
    const result: SignatureResult = labelsDiffer ? "malformed" : v.result;
    const payload = labelsDiffer ? undefined : v.payload;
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
  const best = mine.reduce((a, b) => (rank(b.result) < rank(a.result) ? b : a));
  const base = { receipt_version: newest, unsigned_reason: reason, kid: best.kid };
  const signed = mine.filter((c) => c.payload !== undefined);
  const first = signed[0]?.payload;
  if (first === undefined) return { ...base, result: best.result };
  // every entry counted as valid in one version carries byte-identical payloads
  const bytes = canonicalBytes(first);
  if (!signed.every((c) => c.payload !== undefined && sameBytes(canonicalBytes(c.payload), bytes)))
    return { ...base, result: "malformed" };
  const result = best.result as "valid" | "valid_key_retired";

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
  return { ...base, result, payload: first };
};

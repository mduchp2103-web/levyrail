// The signed payload of a Levyrail receipt (ADR-018 §2): `levyrail.signed_receipt.v1`, and v2 for
// an undo's receipt, which is v1 plus `undoes` (ADR-020 §3.6). Both are closed: every object has
// exactly its own keys, so a verifier refuses any key it does not know.

export const SIGNED_RECEIPT_V1 = "levyrail.signed_receipt.v1";
export const SIGNED_RECEIPT_V2 = "levyrail.signed_receipt.v2";

export interface SignedCheck {
  readonly check: string;
  readonly result: "pass" | "fail" | "unknown";
  readonly checked_at: string;
}

export interface SignedReceiptPayloadV1 {
  readonly iss: string;
  readonly schema: typeof SIGNED_RECEIPT_V1;
  readonly action_id: string;
  readonly receipt_version: number;
  readonly type: string;
  readonly snapshot: { readonly hash: string };
  readonly target?: { readonly host: string };
  readonly execution: {
    readonly status: "SUCCEEDED" | "FAILED" | "UNKNOWN";
    readonly closed_at: string | null;
  };
  readonly verification: {
    readonly status: "VERIFIED" | "FAILED" | "UNKNOWN" | "NOT_CHECKED";
    readonly evidence_level: "self_reported" | "observed" | "verified" | null;
    readonly checks: readonly SignedCheck[];
  };
}

export interface SignedReceiptPayloadV2 extends Omit<SignedReceiptPayloadV1, "schema"> {
  readonly schema: typeof SIGNED_RECEIPT_V2;
  /** The id of the action this undo reverses (ADR-020 §2.7). */
  readonly undoes: string;
}

export type SignedReceiptPayload = SignedReceiptPayloadV1 | SignedReceiptPayloadV2;

export type PayloadCheck =
  | { readonly ok: true; readonly payload: SignedReceiptPayload }
  | { readonly ok: false; readonly path: string; readonly problem: string };

const DNS_LABEL = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
// The API's public origin, as the database admits it (ADR-018a §2.1, `receipt_signing_keys_issuer`).
const ISSUER = new RegExp(
  `^(https://${DNS_LABEL}(\\.${DNS_LABEL})*|http://(localhost|127\\.0\\.0\\.1))(:[0-9]{1,5})?$`,
);
const HOST = new RegExp(`^${DNS_LABEL}(\\.${DNS_LABEL})*$`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTION_TYPE = /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const CHECK = /^[a-z][a-z0-9_]{0,63}$/;
const TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/;

const EXECUTION = ["SUCCEEDED", "FAILED", "UNKNOWN"];
const VERIFICATION = ["VERIFIED", "FAILED", "UNKNOWN", "NOT_CHECKED"];
const EVIDENCE = ["self_reported", "observed", "verified"];
const RESULTS = ["pass", "fail", "unknown"];

class Bad extends Error {
  constructor(
    readonly path: string,
    readonly problem: string,
  ) {
    super(`${path}: ${problem}`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `v` is an object with exactly `required` and at most `optional` as its keys. */
const exact = (
  v: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> => {
  if (!isObject(v)) throw new Bad(path, "not an object");
  for (const k of Object.keys(v))
    if (!required.includes(k) && !optional.includes(k))
      throw new Bad(`${path}.${k}`, "unknown key");
  for (const k of required) if (!(k in v)) throw new Bad(`${path}.${k}`, "missing");
  return v;
};

const text = (v: unknown, path: string, re: RegExp): string => {
  if (typeof v !== "string" || !re.test(v)) throw new Bad(path, "not the expected form");
  return v;
};

const oneOf = (v: unknown, path: string, values: readonly string[]): string => {
  if (typeof v !== "string" || !values.includes(v)) throw new Bad(path, "not a known value");
  return v;
};

/** An instant in UTC with exactly three fractional digits that exists in the calendar. */
const time = (v: unknown, path: string): string => {
  const m = typeof v === "string" ? TIME.exec(v) : null;
  if (m === null) throw new Bad(path, "not a UTC time with milliseconds");
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const at = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    at.getUTCFullYear() !== y ||
    at.getUTCMonth() !== mo - 1 ||
    at.getUTCDate() !== d ||
    at.getUTCHours() !== h ||
    at.getUTCMinutes() !== mi ||
    at.getUTCSeconds() !== s
  )
    throw new Bad(path, "not a time that exists");
  return v as string;
};

// Byte-wise order of the strings as they appear in the payload (ADR-018 §2, "Order"); every one is
// ASCII, so comparing UTF-16 code units is comparing bytes.
const order = (a: SignedCheck, b: SignedCheck): number => {
  for (const k of ["checked_at", "check", "result"] as const)
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  return 0;
};

const parse = (v: unknown): SignedReceiptPayload => {
  if (!isObject(v)) throw new Bad("$", "not an object");
  // The schema decides the keys: a v2 payload without `undoes`, or a v1 payload with it, is
  // refused (ADR-020 §3.6).
  const schema = v["schema"];
  if (schema !== SIGNED_RECEIPT_V1 && schema !== SIGNED_RECEIPT_V2)
    throw new Bad("$.schema", "not a known schema");
  const keys = [
    "iss",
    "schema",
    "action_id",
    "receipt_version",
    "type",
    "snapshot",
    "execution",
    "verification",
  ];
  if (schema === SIGNED_RECEIPT_V2) keys.push("undoes");
  const top = exact(v, "$", keys, ["target"]);
  text(top["iss"], "$.iss", ISSUER);
  text(top["action_id"], "$.action_id", UUID);
  const rv = top["receipt_version"];
  if (typeof rv !== "number" || !Number.isSafeInteger(rv) || rv < 1)
    throw new Bad("$.receipt_version", "not an integer of at least 1");
  text(top["type"], "$.type", ACTION_TYPE);
  text(exact(top["snapshot"], "$.snapshot", ["hash"])["hash"], "$.snapshot.hash", HASH);
  // `target` is absent when the host is not public, never `{}` or `null` (ADR-018 §2).
  if ("target" in top)
    text(exact(top["target"], "$.target", ["host"])["host"], "$.target.host", HOST);
  const ex = exact(top["execution"], "$.execution", ["status", "closed_at"]);
  const status = oneOf(ex["status"], "$.execution.status", EXECUTION);
  // `closed_at` is `null` exactly while the execution is UNKNOWN (ADR-018 §2).
  if (status === "UNKNOWN") {
    if (ex["closed_at"] !== null) throw new Bad("$.execution.closed_at", "set while UNKNOWN");
  } else time(ex["closed_at"], "$.execution.closed_at");
  const ve = exact(top["verification"], "$.verification", ["status", "evidence_level", "checks"]);
  oneOf(ve["status"], "$.verification.status", VERIFICATION);
  if (ve["evidence_level"] !== null)
    oneOf(ve["evidence_level"], "$.verification.evidence_level", EVIDENCE);
  const checks = ve["checks"];
  if (!Array.isArray(checks)) throw new Bad("$.verification.checks", "not an array");
  checks.forEach((c: unknown, i) => {
    const p = `$.verification.checks[${String(i)}]`;
    const e = exact(c, p, ["check", "result", "checked_at"]);
    text(e["check"], `${p}.check`, CHECK);
    oneOf(e["result"], `${p}.result`, RESULTS);
    time(e["checked_at"], `${p}.checked_at`);
    if (i > 0 && order(checks[i - 1] as SignedCheck, e as unknown as SignedCheck) > 0)
      throw new Bad(p, "out of order: checked_at, then check, then result");
  });
  if (schema === SIGNED_RECEIPT_V2) text(top["undoes"], "$.undoes", UUID);
  return v as unknown as SignedReceiptPayload;
};

/**
 * Checks that `value` (already parsed from JSON) is a v1 or v2 signed payload with exactly its own
 * keys. It does not check the issuer against an expected one, nor the bytes: the verifier does both.
 */
export const checkSignedReceiptPayload = (value: unknown): PayloadCheck => {
  try {
    return { ok: true, payload: parse(value) };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, path: e.path, problem: e.problem };
    throw e;
  }
};

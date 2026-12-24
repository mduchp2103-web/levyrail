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
const HOST_FORM = new RegExp(`^${DNS_LABEL}(\\.${DNS_LABEL})+$`);
/** Names that are not on the public internet, whatever their label (spec §6.6). */
const LOCAL_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "localdomain",
  "lan",
  "home",
  "corp",
  "intranet",
  "test",
  "invalid",
  "example",
];
/** Not private, loopback, link-local, shared, documentation, multicast or reserved (spec §6.6). */
const isPublicIpv4 = (host: string): boolean => {
  const [a = 0, b = 0, c = 0] = host.split(".").map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
};
/**
 * The public-host rule of spec §6.6, the same as the contract's: a public IPv4 address in its one
 * dotted-quad spelling, or a name of at least two labels, at most 253 characters, whose last label
 * is not a number and not a local-only suffix.
 */
const isPublicHost = (host: string): boolean => {
  if (host.length > 253 || !HOST_FORM.test(host)) return false;
  if (/^[0-9.]+$/.test(host))
    return (
      /^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/.test(host) &&
      host.split(".").every((o) => Number(o) <= 255) &&
      isPublicIpv4(host)
    );
  const last = host.slice(host.lastIndexOf(".") + 1);
  return !/^(0x[0-9a-f]*|[0-9]+)$/.test(last) && !LOCAL_SUFFIXES.includes(last);
};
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
  for (const k of required) if (!Object.hasOwn(v, k)) throw new Bad(`${path}.${k}`, "missing");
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
  // Years 1 to 9999, as Python's datetime holds them, so both SDKs agree on year 0000.
  if (y === 0) throw new Bad(path, "year 0000");
  // setUTCFullYear, not Date.UTC, which reads the years 0 to 99 as 1900 to 1999.
  const at = new Date(0);
  at.setUTCFullYear(y, mo - 1, d);
  at.setUTCHours(h, mi, s);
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
  // At most the contract's `ReceiptIssuer` length: scheme, a 253-character host and a port.
  const iss = text(top["iss"], "$.iss", ISSUER);
  if (iss.length > 8 + 253 + 6) throw new Bad("$.iss", "too long");
  text(top["action_id"], "$.action_id", UUID);
  const rv = top["receipt_version"];
  if (typeof rv !== "number" || !Number.isSafeInteger(rv) || rv < 1)
    throw new Bad("$.receipt_version", "not an integer of at least 1");
  text(top["type"], "$.type", ACTION_TYPE);
  text(exact(top["snapshot"], "$.snapshot", ["hash"])["hash"], "$.snapshot.hash", HASH);
  // `target` is absent when the host is not public, never `{}` or `null` (ADR-018 §2).
  if (Object.hasOwn(top, "target")) {
    const host = exact(top["target"], "$.target", ["host"])["host"];
    if (typeof host !== "string" || !isPublicHost(host))
      throw new Bad("$.target.host", "not a public host (spec §6.6)");
  }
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
  // An index loop, so a hole of a sparse array is refused as "not an object".
  for (let i = 0; i < checks.length; i++) {
    const p = `$.verification.checks[${String(i)}]`;
    const e = exact(checks[i], p, ["check", "result", "checked_at"]);
    text(e["check"], `${p}.check`, CHECK);
    oneOf(e["result"], `${p}.result`, RESULTS);
    time(e["checked_at"], `${p}.checked_at`);
    // Non-decreasing: ADR-018 §2 fixes the order, not uniqueness, so two equal entries are kept.
    if (i > 0 && order(checks[i - 1] as SignedCheck, e as unknown as SignedCheck) > 0)
      throw new Bad(p, "out of order: checked_at, then check, then result");
  }
  if (schema === SIGNED_RECEIPT_V2) text(top["undoes"], "$.undoes", UUID);
  return v as unknown as SignedReceiptPayload;
};

/**
 * Checks that `value` (already parsed from JSON) is a v1 or v2 signed payload with exactly its own
 * keys and the forms of ADR-018 §2. It does not check the issuer against an expected one, nor the
 * bytes: the verifier does both. Nor does it relate fields to each other beyond what §2 states
 * (`closed_at` and `UNKNOWN`): the database builds the payload, and a signature covers it as built.
 */
export const checkSignedReceiptPayload = (value: unknown): PayloadCheck => {
  try {
    return { ok: true, payload: parse(value) };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, path: e.path, problem: e.problem };
    throw e;
  }
};

/** The forms above, for the verification receipt's checker (`verification.ts`); not exported by
 * the package. */
export const payloadForms = {
  Bad,
  exact,
  text,
  oneOf,
  time,
  order,
  isObject,
  ISSUER,
  UUID,
  ACTION_TYPE,
  HASH,
  CHECK,
  RESULTS,
} as const;

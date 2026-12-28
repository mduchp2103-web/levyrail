import { type Json, jcs, marksInLimit } from "@levyrail/contracts";

/** Closed list (docs/lev-013/spec.md §2). The API answers each with `422 invalid_payload`. */
export const PAYLOAD_ERROR_CODES = [
  "not_json",
  "number_not_integer",
  "string_invalid",
  "duplicate_key",
  "too_deep",
  "too_large",
] as const;
export type PayloadErrorCode = (typeof PAYLOAD_ERROR_CODES)[number];

/** A payload that breaks the canonical rules of ADR-006 §2.8. Never carries the offending value. */
export class PayloadError extends Error {
  override readonly name = "PayloadError";
  constructor(
    readonly code: PayloadErrorCode,
    /** JSON path of the first violation, e.g. `$.items[3].price`. */
    readonly path: string,
  ) {
    super(`payload: ${code} at ${path}`);
  }
}

export const MAX_PAYLOAD_DEPTH = 16;
export const MAX_PAYLOAD_BYTES = 65_536;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function text(s: string, path: string): string {
  // too many combining marks in a row: refused before anything normalises them
  if (LONE_SURROGATE.test(s) || !marksInLimit(s)) throw new PayloadError("string_invalid", path);
  return s.normalize("NFC");
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const child = (path: string, key: string) =>
  IDENT.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;

/** `depth` is the depth of `v` itself when it is a container: the payload object is 1. */
function walk(v: unknown, path: string, depth: number): Json {
  if (v === null) return null;
  switch (typeof v) {
    case "boolean":
      return v;
    case "string":
      return text(v, path);
    case "number":
      if (!Number.isFinite(v)) throw new PayloadError("not_json", path);
      if (!Number.isSafeInteger(v)) throw new PayloadError("number_not_integer", path);
      return v === 0 ? 0 : v; // -0 is 0
    case "object":
      break;
    default:
      throw new PayloadError("not_json", path);
  }
  if (depth > MAX_PAYLOAD_DEPTH) throw new PayloadError("too_deep", path);
  if (Array.isArray(v)) {
    const out: Json[] = [];
    // Indexed loop: a hole reads as undefined and is refused, never skipped.
    for (let i = 0; i < v.length; i++) out.push(walk(v[i], `${path}[${String(i)}]`, depth + 1));
    return out;
  }
  const proto = Object.getPrototypeOf(v) as unknown;
  if (
    (proto !== Object.prototype && proto !== null) ||
    Object.getOwnPropertySymbols(v).length > 0
  ) {
    throw new PayloadError("not_json", path);
  }
  const out: Record<string, Json> = {};
  for (const [rawKey, value] of Object.entries(v)) {
    const at = child(path, rawKey);
    const key = text(rawKey, at);
    if (Object.hasOwn(out, key)) throw new PayloadError("duplicate_key", at);
    // defineProperty: a key named `__proto__` is data like any other and never sets a prototype.
    Object.defineProperty(out, key, {
      value: walk(value, at, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Any JSON value in canonical form (strings and keys in NFC). Used for payload parts. */
export function canonicalValue(value: unknown, path = "$"): Json {
  return walk(value, path, 1);
}

/**
 * The canonical payload of ADR-006 §2.8: same structure, every string and key in NFC. It never
 * repairs: a float, a duplicate key after NFC, depth above 16 or a canonical size above 64 KiB
 * throws `PayloadError`. The top level is an object.
 */
export function canonicalPayload(payload: unknown): { [key: string]: Json } {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new PayloadError("not_json", "$");
  }
  const out = walk(payload, "$", 1) as { [key: string]: Json };
  if (Buffer.byteLength(jcs(out), "utf8") > MAX_PAYLOAD_BYTES) {
    throw new PayloadError("too_large", "$");
  }
  return out;
}

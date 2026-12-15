// JSON Canonicalization Scheme (RFC 8785), the one canonicalizer that makes the bytes Levyrail signs
// (ADR-018 §2, §6: the worker imports it from here). Numbers and strings are serialized as
// ECMAScript's JSON.stringify does, which is what RFC 8785 §3.2.2 prescribes; object members are
// sorted by their names as UTF-16 code units (§3.2.3), which is how JavaScript compares strings.

/** A value that JSON can carry. `undefined`, functions, symbols and bigints are refused. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

/** Thrown for a value RFC 8785 cannot canonicalize. */
export class CanonicalizeError extends Error {
  override readonly name = "CanonicalizeError";
}

// A lone surrogate is not valid Unicode, so RFC 8785 §3.2.2.2 leaves it no form.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const str = (s: string, path: string): string => {
  if (LONE_SURROGATE.test(s)) throw new CanonicalizeError(`${path}: a lone surrogate`);
  return JSON.stringify(s);
};

const serialize = (v: unknown, path: string, seen: Set<object>): string => {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new CanonicalizeError(`${path}: not a finite number`);
      // ECMAScript Number::toString (RFC 8785 §3.2.2.3); -0 serializes as 0.
      return JSON.stringify(v);
    case "string":
      return str(v, path);
    case "object":
      break;
    default:
      throw new CanonicalizeError(`${path}: ${typeof v} is not JSON`);
  }
  const o = v;
  if (seen.has(o)) throw new CanonicalizeError(`${path}: a cycle`);
  seen.add(o);
  let out: string;
  if (Array.isArray(o)) {
    out = `[${o.map((x, i) => serialize(x, `${path}[${String(i)}]`, seen)).join(",")}]`;
  } else {
    const proto = Object.getPrototypeOf(o) as unknown;
    if (proto !== Object.prototype && proto !== null)
      throw new CanonicalizeError(`${path}: not a plain object`);
    const names = Object.keys(o).sort();
    out = `{${names
      .map((k) => {
        const x = (o as Record<string, unknown>)[k];
        if (x === undefined) throw new CanonicalizeError(`${path}.${k}: undefined is not JSON`);
        return `${str(k, path)}:${serialize(x, `${path}.${k}`, seen)}`;
      })
      .join(",")}}`;
  }
  seen.delete(o);
  return out;
};

/** The RFC 8785 text of `value`. Throws `CanonicalizeError` for a value it has no form for. */
export const canonicalize = (value: unknown): string => serialize(value, "$", new Set());

/** The RFC 8785 bytes of `value` in UTF-8: what Levyrail signs (ADR-018 §2). */
export const canonicalBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(canonicalize(value));

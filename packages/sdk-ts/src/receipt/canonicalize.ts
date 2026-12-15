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

/** Nesting deeper than this is refused: a signed payload is four levels deep (ADR-018 §2). */
export const MAX_DEPTH = 64;

// A lone surrogate is not valid Unicode, so RFC 8785 §3.2.2.2 leaves it no form. A loop, not a
// regular expression with a lookbehind, so that older engines can load the SDK.
const hasLoneSurrogate = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
};

const str = (s: string, path: string): string => {
  if (hasLoneSurrogate(s)) throw new CanonicalizeError(`${path}: a lone surrogate`);
  return JSON.stringify(s);
};

const serialize = (v: unknown, path: string, seen: Set<object>, depth: number): string => {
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
  if (depth >= MAX_DEPTH)
    throw new CanonicalizeError(`${path}: nested deeper than ${String(MAX_DEPTH)}`);
  if (seen.has(o)) throw new CanonicalizeError(`${path}: a cycle`);
  // Refuse what would otherwise be dropped silently: a signer must not sign less than it was given.
  if (Object.getOwnPropertySymbols(o).length > 0)
    throw new CanonicalizeError(`${path}: a symbol-keyed property`);
  seen.add(o);
  let out: string;
  if (Array.isArray(o)) {
    // An own property beside the indexes would be dropped: refuse it, as for objects.
    if (Object.keys(o).length !== o.length)
      throw new CanonicalizeError(`${path}: an array with other own properties`);
    const items: string[] = [];
    // An index loop, so a hole of a sparse array reaches the `undefined` refusal.
    for (let i = 0; i < o.length; i++) {
      const p = `${path}[${String(i)}]`;
      const x: unknown = o[i];
      if (x === undefined) throw new CanonicalizeError(`${p}: undefined is not JSON`);
      items.push(serialize(x, p, seen, depth + 1));
    }
    out = `[${items.join(",")}]`;
  } else {
    const proto = Object.getPrototypeOf(o) as unknown;
    if (proto !== Object.prototype && proto !== null)
      throw new CanonicalizeError(`${path}: not a plain object`);
    if (Object.getOwnPropertyNames(o).length !== Object.keys(o).length)
      throw new CanonicalizeError(`${path}: a non-enumerable property`);
    const names = Object.keys(o).sort();
    out = `{${names
      .map((k) => {
        const x = (o as Record<string, unknown>)[k];
        if (x === undefined) throw new CanonicalizeError(`${path}.${k}: undefined is not JSON`);
        return `${str(k, path)}:${serialize(x, `${path}.${k}`, seen, depth + 1)}`;
      })
      .join(",")}}`;
  }
  seen.delete(o);
  return out;
};

/** The RFC 8785 text of `value`. Throws `CanonicalizeError` for a value it has no form for. */
export const canonicalize = (value: unknown): string => serialize(value, "$", new Set(), 0);

/** The RFC 8785 bytes of `value` in UTF-8: what Levyrail signs (ADR-018 §2). */
export const canonicalBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(canonicalize(value));

import { createHash } from "node:crypto";

/** Plain JSON: what `jcs` accepts. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function str(s: string, path: string): string {
  if (LONE_SURROGATE.test(s)) throw new TypeError(`JCS: lone surrogate in string at ${path}`);
  // ECMAScript JSON string serialization is the one RFC 8785 §3.2.2.2 prescribes.
  return JSON.stringify(s);
}

function ser(v: unknown, path: string): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "string":
      return str(v, path);
    case "number":
      if (!Number.isFinite(v)) throw new TypeError(`JCS: ${String(v)} at ${path} is not JSON`);
      // ECMAScript Number serialization (RFC 8785 §3.2.2.3); -0 becomes "0".
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v))
        return `[${v.map((x, i) => ser(x, `${path}[${String(i)}]`)).join(",")}]`;
      const proto = Object.getPrototypeOf(v) as unknown;
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError(`JCS: ${path} is not a plain object`);
      }
      // Sorted by UTF-16 code units (RFC 8785 §3.2.3): the default JS string order.
      const keys = Object.keys(v).sort();
      const o = v as Record<string, unknown>;
      return `{${keys.map((k) => `${str(k, path)}:${ser(o[k], `${path}.${k}`)}`).join(",")}}`;
    }
    default:
      throw new TypeError(`JCS: ${typeof v} at ${path} is not JSON`);
  }
}

/** RFC 8785 JSON Canonicalization Scheme. Throws on anything that is not plain JSON. */
export const jcs = (value: unknown): string => ser(value, "$");

/** Hex SHA-256 of the JCS form (UTF-8). */
export const jcsSha256 = (value: unknown): string =>
  createHash("sha256").update(jcs(value), "utf8").digest("hex");

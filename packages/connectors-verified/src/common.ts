import type { Json } from "@levyrail/contracts";
import { type Estimate, SnapshotError, checkedEstimate } from "@levyrail/actions-core";

export type Obj = { readonly [key: string]: Json };
export const isObj = (v: Json | undefined): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Code points, not UTF-16 units: the limits of the spec count characters. */
export const length = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++, n++) if ((s.codePointAt(i) ?? 0) > 0xffff) i++;
  return n;
};

/**
 * The estimate of a connector action (spec §2a): the agent's declared cost of the call, which must
 * be `0`. A refund is the customer's money moving, not Levyrail's cost, so it never holds the
 * LEV-004 budget; declaring it is refused, never quietly changed. A delegated action still needs
 * a known estimate (ADR-007 §2.6).
 */
export function zeroCostEstimate(declared: Estimate | null): Estimate {
  if (declared === null) throw new SnapshotError("estimate_required", "estimate");
  const e = checkedEstimate(declared);
  if (e.state !== "known") throw new SnapshotError("estimate_required", "estimate");
  if (e.amount_micros !== "0")
    throw new SnapshotError("invalid_estimate", "estimate.amount_micros");
  return { ...e, basis: "customer_estimate" };
}

/** RFC 3339 with a four-digit year, a `T`, and `Z` or a numeric offset (the providers' spelling). */
const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * The one way a judge reads a time (#1053, pattern 26, hard rule 6): the milliseconds of an RFC 3339
 * string naming a real instant, else `NaN`. Only a string is a time: `Date.parse` would turn a
 * number or an array into one (`2027`, `[t]`), and accepts spellings (`"2027"`, `"Dec 25 2027"`,
 * `"2026-02-30T…"` rolled into March) that no provider sends. Every caller checks
 * `Number.isFinite` and ends a non-time `unknown`, never a pass.
 */
export function parseTime(v: unknown): number {
  if (typeof v !== "string") return Number.NaN;
  const m = RFC3339.exec(v);
  if (m === null) return Number.NaN;
  // Every group is two or four digits; the offset's are NaN after a `Z` (no offset to check).
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0, oh = 0, om = 0] = m.slice(1).map(Number);
  // The last day of the month: `Date.parse` would roll 2026-02-30 into March.
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const lastDay = mo === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(mo) ? 30 : 31;
  const ok =
    mo >= 1 &&
    mo <= 12 &&
    d >= 1 &&
    d <= lastDay &&
    h <= 23 &&
    mi <= 59 &&
    s <= 59 &&
    !(oh > 23) &&
    !(om > 59);
  return ok ? Date.parse(v) : Number.NaN;
}

/** True when `v` is a time `parseTime` reads. */
export const isTime = (v: unknown): v is string => Number.isFinite(parseTime(v));

/** Shopify's product statuses (F1c §4, ADR-020 §3.2); any other value is a broken answer. Only `active` is live. */
export const SHOPIFY_PRODUCT_STATUS: readonly string[] = [
  "active",
  "draft",
  "archived",
  "unlisted",
];

/** A Notion id as one spelling: lower-case, dashed. Undashed ids are Notion's other form. */
export function canonicalNotionId(v: string | null): string | null {
  if (v === null) return null;
  const hex = v.toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

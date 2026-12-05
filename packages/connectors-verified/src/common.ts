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

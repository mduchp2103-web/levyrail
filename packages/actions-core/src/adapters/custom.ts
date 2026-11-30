import type { Adapter } from "../adapter.js";
import { SnapshotError, checkedEstimate } from "../snapshot.js";

export const CUSTOM_PAYLOAD_SCHEMA = "levyrail.custom.v1";

/**
 * `custom.<verb>`: always registered, delegated only, nothing beyond self-report (ADR-006 §2.1,
 * §2.3). The payload is kept as the canonical form of what the customer sent; there is no target
 * and no verification plan, so such an action never reaches `VERIFIED`.
 */
export const customAdapter: Adapter = {
  types: { domain: "custom" },
  modes: ["delegated"],
  capabilities: { execute: false, observe: false, verify: false, report_cost: false },
  prepare: (payload) => ({ payload_schema: CUSTOM_PAYLOAD_SCHEMA, payload, target: null }),
  estimate: (_prepared, declared) => {
    if (declared === null) throw new SnapshotError("estimate_required", "estimate");
    const e = checkedEstimate(declared);
    if (e.state !== "known") throw new SnapshotError("estimate_required", "estimate");
    return { ...e, basis: "customer_estimate" };
  },
  verification_plan: () => [],
};

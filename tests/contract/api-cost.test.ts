// LEV-014: the cost of an action as a receipt shows it (docs/api-spec-v1.md §3.2 rule 3, §4.9;
// ADR-004 §1, ADR-004b §4, ADR-007 §2.6). Estimated, reserved, metered and reconciled cost are
// four values, and a pending amount is never "0" (hard rule 7). Every negative case changes one
// part of a valid example, so it can only fail for the reason its name gives.
import {
  CostLineV1,
  CostTotalV1,
  CostV1,
  MoneyAmountV1,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

const known = (amount_micros: string, basis: string, extra: object = {}) => ({
  state: "known",
  amount_micros,
  basis,
  ...extra,
});
const pending = { state: "pending", reserved_micros: "250000" };
const na = (note: string) => ({ state: "not_applicable", note });

/** A delegated action once the customer has reported its cost (ADR-007 §2.6). */
const action = {
  kind: "action",
  operation_id: ID,
  cost_status: "METERED",
  amount: known("8341", "customer_reported"),
  estimated: known("250000", "customer_estimate"),
  reserved: na("settled"),
  metered: known("8341", "customer_reported"),
  reconciled: na("no_billing_source"),
};
/** The same action while the customer has not reported yet. */
const waiting = {
  ...action,
  cost_status: "PENDING",
  amount: pending,
  reserved: pending,
  metered: { state: "pending" },
};
const publish = {
  kind: "publish",
  operation_id: null,
  cost_status: "NOT_APPLICABLE",
  amount: na("no_per_publish_fee"),
};
const generation = {
  kind: "generation",
  operation_id: ID,
  cost_status: "RECONCILED",
  amount: known("8341", "provider_billing", { level: "project_period" }),
  estimated: known("120000", "server_cap"),
  metered: known("8341", "provider_usage"),
  reconciled: known("8341", "provider_billing", { level: "project_period" }),
};

describe("a money amount", () => {
  const amount = (over: object) => ok(MoneyAmountV1, over);

  it("is known with a basis, pending with no amount, or not applicable with a note", () => {
    expect(amount(known("8341", "provider_usage"))).toBe(true);
    expect(amount(known("0", "customer_reported"))).toBe(true);
    expect(amount(pending)).toBe(true);
    expect(amount({ state: "pending" })).toBe(true);
    expect(amount(na("no_per_publish_fee"))).toBe(true);
  });

  it("never lets a pending amount read as zero: it has no amount at all", () => {
    expect(amount({ state: "pending", amount_micros: "0" })).toBe(false);
    expect(amount({ state: "pending", known_micros: "0" })).toBe(false);
    expect(amount({ state: "known", basis: "provider_usage" })).toBe(false);
    expect(amount({ state: "known", amount_micros: "1" })).toBe(false); // a figure names its basis
    expect(amount({ state: "unknown" })).toBe(false);
    expect(amount({})).toBe(false);
  });

  it("holds a known amount as a canonical non-negative string, never a number", () => {
    for (const bad of [8341, 8341.5, "-1", "-0", "00", "0123", "1e3", "0.5", " 1", "1\n", "", null])
      expect(amount(known(bad as string, "provider_usage")), String(bad)).toBe(false);
    expect(amount(known("9".repeat(40), "provider_usage"))).toBe(true); // no digit bound in an answer
    expect(amount({ state: "pending", reserved_micros: 250000 })).toBe(false);
    expect(amount({ state: "pending", reserved_micros: "-5" })).toBe(false);
  });

  it("takes a basis and a level as labels (open sets), not as free text", () => {
    for (const good of [
      "server_cap",
      "customer_estimate",
      "customer_reported",
      "provider_billing",
      "fx_ecb",
    ])
      expect(amount(known("1", good)), good).toBe(true);
    for (const bad of ["", "Server_Cap", "a b", "1x", "x".repeat(65), null])
      expect(amount(known("1", bad as string)), String(bad)).toBe(false);
    expect(amount(known("1", "provider_billing", { level: "project_period" }))).toBe(true);
    expect(amount(known("1", "provider_billing", { level: "Project Period" }))).toBe(false);
    expect(amount(known("1", "provider_billing", { level: "" }))).toBe(false);
    expect(amount(na("Not applicable"))).toBe(false);
  });

  it("states a fractional amount exactly, reduced to a positive denominator", () => {
    expect(amount(known("1", "provider_usage", { exact: { num: "1", den: "3" } }))).toBe(true);
    for (const bad of [
      { num: "1", den: "0" },
      { num: "1", den: "03" },
      { num: "-1", den: "3" },
      { num: 1, den: "3" },
      { num: "1" },
    ])
      expect(amount(known("1", "provider_usage", { exact: bad })), JSON.stringify(bad)).toBe(false);
    expect(amount(known("1", "provider_usage", { exact: { num: "1", den: "3", extra: 1 } }))).toBe(
      false,
    );
  });

  it("is strict at every level and names no tenant", () => {
    for (const field of ["org_id", "agent_id", "extra"]) {
      expect(amount({ ...known("1", "provider_usage"), [field]: ID }), field).toBe(false);
      expect(amount({ ...pending, [field]: ID }), field).toBe(false);
      expect(amount({ ...na("x"), [field]: ID }), field).toBe(false);
    }
  });
});

describe("a cost line", () => {
  const line = (over: object) => ok(CostLineV1, { ...action, ...over });

  it("accepts an action line, a waiting one, a publish line and a generation line", () => {
    for (const l of [action, waiting, publish, generation])
      expect(ok(CostLineV1, l), l.kind).toBe(true);
  });

  it("has the four values optional one by one, and the best known amount required", () => {
    for (const field of ["estimated", "reserved", "metered", "reconciled"])
      expect(ok(CostLineV1, without(action, field)), `without ${field}`).toBe(true);
    for (const field of ["kind", "operation_id", "cost_status", "amount"])
      expect(ok(CostLineV1, without(action, field)), `without ${field}`).toBe(false);
  });

  it("takes a cost status from the six of the cost axis, and a kind as an open label", () => {
    for (const s of ["NOT_APPLICABLE", "RESERVED", "PENDING", "METERED", "RECONCILED", "RELEASED"])
      expect(line({ cost_status: s, amount: s === "PENDING" ? pending : action.amount }), s).toBe(
        true,
      );
    for (const bad of ["pending", "SETTLED", "", null])
      expect(line({ cost_status: bad }), String(bad)).toBe(false);
    for (const good of ["action", "publish", "generation", "refund"])
      expect(line({ kind: good }), good).toBe(true);
    for (const bad of ["Action", "", "a b", "x".repeat(65)])
      expect(line({ kind: bad }), bad).toBe(false);
    expect(line({ operation_id: "not-a-uuid" })).toBe(false);
  });

  it("shows a PENDING line with a pending amount, never a known one (rule 7)", () => {
    expect(line({ cost_status: "PENDING", amount: known("0", "customer_reported") })).toBe(false);
    expect(line({ cost_status: "PENDING", amount: na("x") })).toBe(false);
    expect(line({ cost_status: "PENDING", amount: pending })).toBe(true);
    expect(line({ cost_status: "METERED", amount: pending })).toBe(true); // reconciliation still to come
  });

  it("never labels a customer's figure as the provider's (rule 7)", () => {
    for (const slot of ["amount", "estimated", "reserved", "metered", "reconciled"])
      for (const basis of ["provider_usage", "provider_billing"])
        expect(line({ [slot]: known("1", basis) }), `${slot} ${basis}`).toBe(false);
    for (const basis of ["server_cap", "customer_estimate", "customer_reported"])
      expect(line({ metered: known("1", basis) }), basis).toBe(true);
    // a generation line is Levyrail's own measurement and may carry the provider's labels
    expect(ok(CostLineV1, { ...generation, metered: known("1", "provider_usage") })).toBe(true);
  });

  it("is strict and names no tenant", () => {
    for (const field of ["org_id", "client_id", "agent_id", "extra"])
      expect(line({ [field]: ID }), field).toBe(false);
    expect(line({ reserved: { ...pending, org_id: ID } })).toBe(false);
  });
});

describe("the cost of a receipt", () => {
  const total = (over: object) => ok(CostTotalV1, over);
  const cost = (over: object) =>
    ok(CostV1, {
      currency: "USD",
      lines: [action],
      total: { state: "known", amount_micros: "8341" },
      ...over,
    });

  it("states a total as known or pending, each with its own amount field", () => {
    expect(total({ state: "known", amount_micros: "8341" })).toBe(true);
    expect(total({ state: "pending", known_micros: "8341" })).toBe(true);
    expect(total({ state: "known", amount_micros: "8341", exact: { num: "1", den: "3" } })).toBe(
      true,
    );
    expect(total({ state: "pending", amount_micros: "0" })).toBe(false);
    expect(total({ state: "pending" })).toBe(false); // a pending total says what is known so far
    expect(total({ state: "known", known_micros: "1" })).toBe(false);
    expect(total({ state: "known", amount_micros: 8341 })).toBe(false);
    for (const field of ["org_id", "extra"]) {
      expect(total({ state: "known", amount_micros: "1", [field]: ID }), field).toBe(false);
      expect(total({ state: "pending", known_micros: "1", [field]: ID }), field).toBe(false);
    }
    expect(total({ state: "known", amount_micros: "-1" })).toBe(false);
  });

  it("has a total that is pending exactly when a line is pending", () => {
    expect(cost({})).toBe(true);
    expect(cost({ lines: [waiting], total: { state: "pending", known_micros: "0" } })).toBe(true);
    expect(cost({ lines: [waiting], total: { state: "known", amount_micros: "0" } })).toBe(false);
    expect(cost({ lines: [action], total: { state: "pending", known_micros: "8341" } })).toBe(
      false,
    );
    expect(
      cost({ lines: [action, waiting], total: { state: "known", amount_micros: "8341" } }),
    ).toBe(false);
    expect(cost({ lines: [publish], total: { state: "known", amount_micros: "0" } })).toBe(true);
    expect(cost({ lines: [], total: { state: "known", amount_micros: "0" } })).toBe(true);
  });

  it("names a three-letter upper-case currency, bounds its lines, and is strict", () => {
    for (const bad of ["usd", "US", "USDX", ""]) expect(cost({ currency: bad }), bad).toBe(false);
    const many = (n: number) => Array.from({ length: n }, () => publish);
    expect(cost({ lines: many(200), total: { state: "known", amount_micros: "0" } })).toBe(true);
    expect(cost({ lines: many(201), total: { state: "known", amount_micros: "0" } })).toBe(false);
    expect(cost({ org_id: ID })).toBe(false);
    expect(cost({ total: { state: "known", amount_micros: "1", org_id: ID } })).toBe(false);
    for (const field of ["currency", "lines", "total"])
      expect(
        ok(
          CostV1,
          without(
            { currency: "USD", lines: [], total: { state: "known", amount_micros: "0" } },
            field,
          ),
        ),
        field,
      ).toBe(false);
  });
});

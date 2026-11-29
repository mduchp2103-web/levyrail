// LEV-014: the public schemas of delegated mode (packages/contracts/src/api) say what
// docs/api-spec-v1.md §4 says: strict requests, money as strings, bounded lists, enums in step
// with the database.
import {
  BudgetStatus,
  EXECUTION_STATUS_VALUES,
  ExecutionTokenRequest,
  ProposeGenericActionRequest,
  ProposeGenericActionResponse,
  ReportResultRequest,
  ReportResultResponse,
  ResolveUnknownRequest,
} from "@levyrail/contracts";
import { EXECUTION_STATUSES } from "@levyrail/db";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const T = "2026-12-10T10:00:00Z";
const HASH = "a".repeat(64);

const propose = {
  type: "http.request",
  payload: { url: "https://api.example.com/v1/orders", method: "POST" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: T,
};
const report = {
  token: "lrx1.k1.t1.1796000000.mac",
  outcome: "succeeded",
  external_action_id: "order-42",
  cost: {
    state: "reported",
    items: [{ provider_id: "stripe", provider_request_id: "req_1", amount_micros: "8341" }],
  },
};
/** The one thing the tests use of a zod schema. */
interface Parser {
  safeParse(value: unknown): { success: boolean };
}

const requests: [string, Parser, unknown][] = [
  ["ProposeGenericActionRequest", ProposeGenericActionRequest, propose],
  ["ExecutionTokenRequest", ExecutionTokenRequest, { ttl_seconds: 60 }],
  ["ReportResultRequest", ReportResultRequest, report],
  [
    "ResolveUnknownRequest",
    ResolveUnknownRequest,
    { resolution: "confirmed_not_written", note: "checked the target system" },
  ],
];

describe("request schemas", () => {
  it.each(requests)("%s accepts its documented example", (_name, schema, example) => {
    expect(schema.safeParse(example).success).toBe(true);
  });

  it.each(requests)(
    "%s refuses a principal or any unknown field (hard rule 2)",
    (_n, schema, ex) => {
      for (const field of ["org_id", "client_id", "agent_id", "user_id", "extra"])
        expect(schema.safeParse({ ...(ex as object), [field]: ID }).success, field).toBe(false);
    },
  );
});

describe("propose", () => {
  const parse = (over: object) => ProposeGenericActionRequest.safeParse({ ...propose, ...over });

  it("takes money as a string of micro-units, zero included, never a number or a negative", () => {
    const est = (amount_micros: unknown) => parse({ estimate: { amount_micros, currency: "USD" } });
    expect(est("0").success).toBe(true);
    expect(est(250000).success).toBe(false);
    expect(est("-1").success).toBe(false);
    expect(est("0.5").success).toBe(false);
    expect(est("1e3").success).toBe(false);
  });

  it("requires an estimate, a three-letter currency and a well-formed type", () => {
    const noEstimate = Object.fromEntries(
      Object.entries(propose).filter(([k]) => k !== "estimate"),
    );
    expect(ProposeGenericActionRequest.safeParse(noEstimate).success).toBe(false);
    expect(parse({ estimate: { amount_micros: "1", currency: "usd" } }).success).toBe(false);
    for (const type of ["Publish", "cms.", ".x", "a.b.c", `${"d".repeat(33)}.x`])
      expect(parse({ type }).success, type).toBe(false);
    for (const type of ["social.post", "custom.send_invoice_email", "cms.publish_post"])
      expect(parse({ type }).success, type).toBe(true);
  });

  it("accepts managed so that a customer key gets a 403, not a 400", () => {
    expect(parse({ execution_mode: "managed" }).success).toBe(true);
    expect(parse({ execution_mode: "robot" }).success).toBe(false);
  });

  it("answers with the policy decision and a null version when no policy exists", () => {
    const res = {
      action_id: ID,
      type: "http.request",
      execution_mode: "delegated",
      snapshot_schema: "levyrail.action.v1",
      snapshot_hash: HASH,
      expires_at: T,
      policy: { version: null, decision: "REQUIRE_APPROVAL" },
    };
    expect(ProposeGenericActionResponse.safeParse(res).success).toBe(true);
    expect(
      ProposeGenericActionResponse.safeParse({ ...res, policy: { decision: "MAYBE" } }).success,
    ).toBe(false);
  });
});

describe("result report", () => {
  const parse = (over: object) => ReportResultRequest.safeParse({ ...report, ...over });
  const item = (n: number) => ({
    provider_id: "stripe",
    provider_request_id: `req_${String(n)}`,
    amount_micros: "1",
  });

  it("is bounded: 50 cost items, 32 usage entries, a 255-character id", () => {
    const items = (n: number) => ({
      cost: { state: "reported", items: Array.from({ length: n }, (_, i) => item(i)) },
    });
    expect(parse(items(50)).success).toBe(true);
    expect(parse(items(51)).success).toBe(false);
    expect(parse({ cost: { state: "reported", items: [] } }).success).toBe(true);
    const usage = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(i)}`, i]));
    const withUsage = (n: number) => ({
      cost: { state: "reported", items: [{ ...item(1), usage: usage(n) }] },
    });
    expect(parse(withUsage(32)).success).toBe(true);
    expect(parse(withUsage(33)).success).toBe(false);
    expect(parse({ external_action_id: "x".repeat(256) }).success).toBe(false);
  });

  it("states cost as unknown or as a reported list, never a bare number", () => {
    expect(parse({ cost: { state: "unknown" } }).success).toBe(true);
    expect(parse({ cost: { state: "unknown", items: [] } }).success).toBe(false);
    expect(parse({ cost: 0 }).success).toBe(false);
    expect(
      parse({ cost: { state: "reported", items: [{ ...item(1), amount_micros: 8341 }] } }).success,
    ).toBe(false);
    expect(parse({ outcome: "done" }).success).toBe(false);
  });

  it("marks a duplicate item in the answer", () => {
    const res = {
      action_id: ID,
      outcome: "succeeded",
      late: false,
      execution_status: "SUCCEEDED",
      evidence_level: "self_reported",
      cost: { state: "reported", items: [{ ...item(1), duplicate: true }] },
    };
    expect(ReportResultResponse.safeParse(res).success).toBe(true);
    expect(
      ReportResultResponse.safeParse({ ...res, cost: { state: "reported", items: [item(1)] } })
        .success,
    ).toBe(false);
  });
});

describe("operator resolution", () => {
  it("requires a non-blank note to resolve an UNKNOWN", () => {
    const resolve = (note: string) =>
      ResolveUnknownRequest.safeParse({ resolution: "confirmed_executed", note });
    expect(resolve("seen in the target").success).toBe(true);
    expect(resolve("  ").success).toBe(false);
  });
});

describe("budget check", () => {
  const budget = {
    budget_id: ID,
    currency: "USD",
    period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
    limit_micros: "10000000",
    spent_micros: "8341",
    held_micros: "250000",
    available_micros: "9741659",
    blocked: false,
    blocked_reason: null,
  };

  it("holds every amount as an integer string, a negative available after an overage included", () => {
    expect(BudgetStatus.safeParse(budget).success).toBe(true);
    expect(BudgetStatus.safeParse({ ...budget, available_micros: "-120000" }).success).toBe(true);
    expect(BudgetStatus.safeParse({ ...budget, spent_micros: 8341 }).success).toBe(false);
    expect(BudgetStatus.safeParse({ ...budget, held_micros: "0.25" }).success).toBe(false);
  });

  it("states whether it is blocked and why, and names no tenant", () => {
    expect(
      BudgetStatus.safeParse({ ...budget, blocked: true, blocked_reason: "overage" }).success,
    ).toBe(true);
    expect(BudgetStatus.safeParse({ ...budget, org_id: ID }).success).toBe(false);
  });
});

describe("enums stay in step with the database", () => {
  it("lists the execution statuses of actions.execution_status", () => {
    expect([...EXECUTION_STATUS_VALUES]).toEqual([...EXECUTION_STATUSES]);
  });
});

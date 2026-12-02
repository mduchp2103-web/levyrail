// LEV-014: the public schemas of delegated mode (packages/contracts/src/api) say what
// docs/api-spec-v1.md §4.1–§4.3 says: strict requests, money as canonical strings, bounded lists,
// text that the database can store. Every negative case below fixes all other fields to valid
// values, so it can only fail for the reason its name gives.
import {
  EXECUTION_STATUS_VALUES,
  ExecutionTokenRequest,
  ExecutionTokenResponse,
  ProposeGenericActionRequest,
  ProposeGenericActionResponse,
  ReportResultRequest,
  ReportResultResponse,
} from "../../packages/contracts/src/api/index.js";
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
const item = { provider_id: "stripe", provider_request_id: "req_1", amount_micros: "8341" };
const report = {
  execution_token: "lrx1.k1.t1.1796000000.mac",
  outcome: "succeeded",
  external_action_id: "order-42",
  cost: { state: "reported", items: [item] },
};

/** The one thing the tests use of a zod schema. */
interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;

const requests: [string, Parser, object][] = [
  ["ProposeGenericActionRequest", ProposeGenericActionRequest, propose],
  ["ExecutionTokenRequest", ExecutionTokenRequest, { ttl_seconds: 60 }],
  ["ReportResultRequest", ReportResultRequest, report],
];

describe("request schemas", () => {
  it.each(requests)("%s accepts its documented example", (_name, schema, example) => {
    expect(ok(schema, example)).toBe(true);
  });

  it.each(requests)("%s refuses a principal or any unknown field", (_name, schema, example) => {
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "extra"])
      expect(ok(schema, { ...example, [field]: ID }), field).toBe(false);
  });

  it("is strict at every nested level, not only at the top", () => {
    const withEstimate = { ...propose, estimate: { ...propose.estimate, org_id: ID } };
    const withItem = { ...report, cost: { state: "reported", items: [{ ...item, org_id: ID }] } };
    const withCost = { ...report, cost: { state: "unknown", org_id: ID } };
    expect(ok(ProposeGenericActionRequest, withEstimate)).toBe(false);
    expect(ok(ReportResultRequest, withItem)).toBe(false);
    expect(ok(ReportResultRequest, withCost)).toBe(false);
  });
});

describe("propose", () => {
  const parse = (over: object) => ok(ProposeGenericActionRequest, { ...propose, ...over });
  const est = (amount_micros: unknown) => parse({ estimate: { amount_micros, currency: "USD" } });

  it("takes money as a canonical string of micro-units: zero included, never a number", () => {
    expect(est("0")).toBe(true);
    expect(est("9223372036854775807")).toBe(true);
    expect(est("9223372036854775808")).toBe(false);
    for (const bad of [250000, 10n, "-1", "-0", "0.5", "1e3", "+1", " 1", "1 ", "1\n", "１２３"])
      expect(est(bad), String(bad)).toBe(false);
  });

  it("refuses an amount that is not canonical or not bounded", () => {
    for (const bad of ["00", "0123", "9".repeat(31)]) expect(est(bad), bad).toBe(false);
  });

  it("requires an estimate and a three-letter upper-case currency", () => {
    const noEstimate = Object.fromEntries(
      Object.entries(propose).filter(([k]) => k !== "estimate"),
    );
    expect(ok(ProposeGenericActionRequest, noEstimate)).toBe(false);
    expect(parse({ estimate: { amount_micros: "1", currency: "usd" } })).toBe(false);
  });

  it("takes a type of the form <domain>.<verb> and nothing else", () => {
    const good = [
      "social.post",
      "custom.send_invoice_email",
      `${"d".repeat(32)}.x`,
      `x.${"a".repeat(64)}`,
    ];
    for (const type of good) expect(parse({ type }), type).toBe(true);
    const bad = ["Publish", "cms.", ".x", "a.b.c", "Cms.publish", "cms.Publish", "1cms.x"];
    bad.push(`${"d".repeat(33)}.x`, `x.${"a".repeat(65)}`, "cms.publish\n");
    for (const type of bad) expect(parse({ type }), type).toBe(false);
  });

  it("accepts managed so that a customer key gets a 403, not a 400", () => {
    expect(parse({ execution_mode: "managed" })).toBe(true);
    expect(parse({ execution_mode: "robot" })).toBe(false);
  });

  it("keeps every own key of the payload as sent: `__proto__` is not dropped before the 422 check", () => {
    const payload = JSON.parse('{"__proto__":{"x":1},"constructor":2,"a":1}') as Record<
      string,
      unknown
    >;
    const r = ProposeGenericActionRequest.safeParse({ ...propose, payload });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(Object.keys(r.data.payload)).toEqual(["__proto__", "constructor", "a"]);
      expect(Object.getPrototypeOf(r.data.payload)).toBe(Object.prototype);
      expect(({} as { x?: number }).x).toBeUndefined();
    }
  });

  it("takes any JSON object as payload; its canonical rules are the server's 422", () => {
    expect(parse({ payload: { n: 1.5, deep: { org_id: "customer data" } } })).toBe(true);
    expect(parse({ payload: [] })).toBe(false);
    expect(parse({ payload: "text" })).toBe(false);
  });

  const response = {
    action_id: ID,
    type: "http.request",
    execution_mode: "delegated",
    snapshot_schema: "levyrail.action.v1",
    snapshot_hash: HASH,
    expires_at: T,
    policy: { version: null, decision: "REQUIRE_APPROVAL" },
  };
  const answer = (over: object) => ok(ProposeGenericActionResponse, { ...response, ...over });

  it("answers with the policy decision; the version is null only when no policy existed", () => {
    expect(answer({})).toBe(true);
    expect(answer({ policy: { version: 3, decision: "ALLOW" } })).toBe(true);
    expect(answer({ policy: { version: null, decision: "MAYBE" } })).toBe(false);
    expect(answer({ policy: { version: 0, decision: "ALLOW" } })).toBe(false);
    expect(answer({ policy: { decision: "ALLOW" } })).toBe(false);
  });

  it("answers in UTC: a request may carry an offset, an answer never does", () => {
    expect(parse({ expires_at: "2026-12-10T17:00:00+07:00" })).toBe(true);
    expect(answer({ expires_at: "2026-12-10T10:00:00.250Z" })).toBe(true);
    expect(answer({ expires_at: "2026-12-10T17:00:00+07:00" })).toBe(false);
    expect(answer({ expires_at: "2026-12-10T10:00:00" })).toBe(false);
  });

  it("is strict on output: the server checks its own answer; the OpenAPI document opens it", () => {
    expect(answer({ extra: 1 })).toBe(false);
  });
});

describe("execution token request", () => {
  it("takes a whole number of seconds from 1 to 600, or nothing", () => {
    for (const good of [{}, { ttl_seconds: 1 }, { ttl_seconds: 600 }])
      expect(ok(ExecutionTokenRequest, good), JSON.stringify(good)).toBe(true);
    for (const bad of [0, 601, 60.5, "60", null, -1])
      expect(ok(ExecutionTokenRequest, { ttl_seconds: bad }), String(bad)).toBe(false);
  });
});

describe("result report", () => {
  const parse = (over: object) => ok(ReportResultRequest, { ...report, ...over });
  const reported = (...items: object[]) => ({ cost: { state: "reported", items } });
  const withItem = (over: object) => parse(reported({ ...item, ...over }));
  const usage = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(i)}`, i]));

  it("is bounded: 50 cost items, 32 usage entries, 255-character ids", () => {
    const items = (n: number) =>
      reported(
        ...Array.from({ length: n }, (_, i) => ({ ...item, provider_request_id: `r${String(i)}` })),
      );
    expect(parse(items(50))).toBe(true);
    expect(parse(items(51))).toBe(false);
    expect(parse(reported())).toBe(true);
    expect(withItem({ usage: usage(32) })).toBe(true);
    expect(withItem({ usage: usage(33) })).toBe(false);
    expect(parse({ external_action_id: "x".repeat(255) })).toBe(true);
    expect(parse({ external_action_id: "x".repeat(256) })).toBe(false);
    expect(withItem({ provider_request_id: "r".repeat(256) })).toBe(false);
  });

  it("states cost as unknown or as a reported list, never a bare number", () => {
    expect(parse({ cost: { state: "unknown" } })).toBe(true);
    expect(parse({ cost: { state: "unknown", items: [] } })).toBe(false);
    expect(parse({ cost: 0 })).toBe(false);
    expect(parse({ cost: { state: "reported" } })).toBe(false);
    expect(parse({ outcome: "done" })).toBe(false);
  });

  it("holds each reported amount as a canonical string", () => {
    for (const bad of [8341, "-1", "00", "0123", "9".repeat(31), "1e3"])
      expect(withItem({ amount_micros: bad }), String(bad)).toBe(false);
    expect(withItem({ amount_micros: "0" })).toBe(true);
    expect(withItem({ amount_micros: "9223372036854775808" })).toBe(false);
  });

  it("takes a provider id in its fixed form and a request id as printable ASCII", () => {
    for (const bad of ["Stripe", "a".repeat(64), "stripe\n", ""])
      expect(withItem({ provider_id: bad }), bad).toBe(false);
    expect(withItem({ provider_id: "a".repeat(63) })).toBe(true);
    for (const bad of [" ", "a b", "a\u0000b", "a\n", "é", "\u200b"])
      expect(withItem({ provider_request_id: bad }), JSON.stringify(bad)).toBe(false);
    expect(withItem({ provider_request_id: "chatcmpl-9fX_2.a:b" })).toBe(true);
    for (const bad of ["", " ", "a\u0000b", "a b"])
      expect(parse({ external_action_id: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("keeps usage to information: no principal key, no money as a number, no NUL", () => {
    expect(withItem({ usage: { input_tokens: 1200, model: "m-1", cached: true } })).toBe(true);
    expect(withItem({ usage: { org_id: "x" } })).toBe(false);
    expect(withItem({ usage: { agent_id: "y" } })).toBe(false);
    expect(withItem({ usage: { tenant: "z" } })).toBe(false);
    expect(withItem({ usage: { cost_micros: 5000000 } })).toBe(false);
    expect(withItem({ usage: { cost_micros: "5000000" } })).toBe(true);
    expect(withItem({ usage: { cost_micros: "05" } })).toBe(false);
    expect(withItem({ usage: { Model: "m" } })).toBe(false);
    expect(withItem({ usage: { model: "a\u0000b" } })).toBe(false);
    expect(withItem({ usage: { nested: { a: 1 } } })).toBe(false);
    expect(withItem({ usage: JSON.parse('{"__proto__":{"a":1}}') as unknown })).toBe(false);
    expect(withItem({ usage: [] })).toBe(false);
  });

  it("takes any string as a token: a wrong one is the server's generic 404, not a 400", () => {
    for (const execution_token of ["lrx1.k1.t1.1.m", "garbage", "x".repeat(5000), ""])
      expect(parse({ execution_token }), execution_token.slice(0, 10)).toBe(true);
    expect(ok(ReportResultRequest, { ...report, execution_token: 12 })).toBe(false);
  });

  it("names the token execution_token, as the answer of the token route does", () => {
    const noToken = Object.fromEntries(
      Object.entries(report).filter(([k]) => k !== "execution_token"),
    );
    expect(ok(ReportResultRequest, noToken)).toBe(false);
    expect(ok(ReportResultRequest, { ...noToken, token: "lrx1.k1.t1.1.m" })).toBe(false);
  });

  it("marks each item recorded or duplicate in the answer, and is strict on output", () => {
    const res = {
      action_id: ID,
      late: false,
      execution_status: "SUCCEEDED",
      evidence_level: "self_reported",
      cost: { state: "reported", items: [{ ...item, status: "duplicate" }] },
    };
    expect(ok(ReportResultResponse, res)).toBe(true);
    const status = (value: unknown) => ({
      ...res,
      cost: { state: "reported", items: [{ ...item, status: value }] },
    });
    expect(ok(ReportResultResponse, status("recorded"))).toBe(true);
    expect(ok(ReportResultResponse, status("counted"))).toBe(false);
    expect(ok(ReportResultResponse, { ...res, cost: { state: "reported", items: [item] } })).toBe(
      false,
    );
    expect(ok(ReportResultResponse, { ...res, receipt_url: "x" })).toBe(false);
  });

  it("answers a token request with the token, its expiry and the approved hash", () => {
    const answer = {
      action_id: ID,
      execution_token: "lrx1.k1.t1.1.m",
      expires_at: T,
      snapshot_hash: HASH,
    };
    expect(ok(ExecutionTokenResponse, answer)).toBe(true);
    expect(ok(ExecutionTokenResponse, { ...answer, token: "x" })).toBe(false);
    expect(ok(ExecutionTokenResponse, { ...answer, expires_at: "2026-12-10T17:00:00+07:00" })).toBe(
      false,
    );
    const noHash = Object.fromEntries(
      Object.entries(answer).filter(([k]) => k !== "snapshot_hash"),
    );
    expect(ok(ExecutionTokenResponse, noHash)).toBe(false);
  });
});

describe("enums stay in step with the database", () => {
  it("lists the execution statuses of actions.execution_status", () => {
    expect([...EXECUTION_STATUS_VALUES]).toEqual([...EXECUTION_STATUSES]);
  });
});

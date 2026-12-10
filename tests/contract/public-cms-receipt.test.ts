// The public receipt of a managed `cms.publish_post` action (docs/api-spec-v1.md §6.6.1,
// docs/lev-002/api-spec.md §4.3): the allowed column only, as optional fields of
// `PublicReceiptV1` that exist exactly on that type. Every negative case changes one part of a
// valid example, so it can only fail for the reason its name gives.
import { PublicReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const T = "2026-12-10T10:00:00Z";
const HASH = "a".repeat(64);
const ok = (value: unknown) => PublicReceiptV1.safeParse(value).success;

const generic = {
  schema: "levyrail.public_receipt.v1",
  action_id: ID,
  type: "http.request",
  snapshot: { hash: HASH },
  target: { host: "shop.example.com" },
  verification: { checks: [{ check: "http_check", result: "pass", checked_at: T }] },
};

const cms = {
  schema: "levyrail.public_receipt.v1",
  action_id: ID,
  type: "cms.publish_post",
  snapshot: { hash: HASH, schema: "levyrail.cms_publish.v1", title: "Hello" },
  target: { host: "blog.example.com", post_id: "42", link: "https://blog.example.com/hello/" },
  authorization: {
    status: "AUTHORIZED",
    approval: { decision: "approve", decided_at: T, approved_by: "client_approver" },
  },
  execution: {
    status: "SUCCEEDED",
    closed_at: T,
    attempts: [{ started_at: T, outcome: "succeeded" }],
  },
  verification: {
    status: "VERIFIED",
    checks: [
      {
        check: "public_url",
        result: "pass",
        checked_at: T,
        url: "https://blog.example.com/hello/",
      },
      { check: "rest_readback", result: "pass", checked_at: T, content_match: true },
    ],
  },
  cost: {
    currency: "USD",
    lines: [
      {
        kind: "publish",
        cost_status: "NOT_APPLICABLE",
        amount: { state: "not_applicable", note: "no_per_publish_fee" },
      },
    ],
    total: { state: "known", amount_micros: "0" },
  },
  events: [
    {
      seq: 1,
      axis: "authorization",
      from: "PENDING",
      to: "AUTHORIZED",
      actor: { kind: "user" },
      source: "approval",
      reason: null,
      occurred_at: T,
    },
    {
      seq: 2,
      axis: "execution",
      from: "QUEUED",
      to: "DISPATCHING",
      actor: { kind: "system" },
      source: "dispatch",
      reason: "lease_expired",
      occurred_at: T,
    },
  ],
};

const set = (o: Record<string, unknown>, path: string[], value: unknown): unknown => {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const inner = (o[head] ?? {}) as Record<string, unknown>;
  return { ...o, [head]: rest.length === 0 ? value : set(inner, rest, value) };
};
const drop = (o: Record<string, unknown>, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

describe("the public receipt of a cms_post action (spec §6.6.1)", () => {
  it("accepts the two valid examples, and one approved by policy (approval null)", () => {
    expect(ok(generic)).toBe(true);
    expect(ok(cms)).toBe(true);
    expect(ok(set(cms, ["authorization", "approval"], null))).toBe(true);
    expect(ok(set(cms, ["target"], { host: "blog.example.com" }))).toBe(true);
    expect(ok(set(cms, ["snapshot"], { hash: HASH, schema: "levyrail.cms_publish.v1" }))).toBe(
      true,
    );
  });

  it("refuses a cms_post receipt without any of its four parts", () => {
    for (const f of ["authorization", "execution", "cost", "events"])
      expect(ok(drop(cms, f)), f).toBe(false);
    expect(ok(set(cms, ["snapshot"], { hash: HASH }))).toBe(false);
    expect(ok(set(cms, ["verification"], { checks: cms.verification.checks }))).toBe(false);
  });

  it("refuses the cms_post fields on any other type", () => {
    for (const f of ["authorization", "execution", "cost", "events"])
      expect(ok({ ...generic, [f]: cms[f as keyof typeof cms] }), f).toBe(false);
    expect(ok(set(generic, ["snapshot", "schema"], "levyrail.cms_publish.v1"))).toBe(false);
    expect(ok(set(generic, ["snapshot", "title"], "Hello"))).toBe(false);
    expect(ok(set(generic, ["verification", "status"], "VERIFIED"))).toBe(false);
    expect(ok(set(generic, ["target", "post_id"], "42"))).toBe(false);
    expect(
      ok(
        set(
          generic,
          ["verification", "checks"],
          [{ check: "http_check", result: "pass", checked_at: T, content_match: true }],
        ),
      ),
    ).toBe(false);
  });

  it("refuses every private field of the receipt (lev-002 §4.3 'never public')", () => {
    expect(ok({ ...cms, workflow_id: ID })).toBe(false);
    expect(ok(set(cms, ["target", "site_id"], ID))).toBe(false);
    expect(ok(set(cms, ["target", "draft_version"], "2026-11-24T10:00:00"))).toBe(false);
    expect(ok(set(cms, ["snapshot", "content"], {}))).toBe(false);
    expect(ok(set(cms, ["authorization", "approval", "approver"], { user_id: ID }))).toBe(false);
    expect(ok(set(cms, ["events"], [{ ...cms.events[0], actor: { kind: "user", id: ID } }]))).toBe(
      false,
    );
    expect(ok(set(cms, ["cost", "lines"], [{ ...cms.cost.lines[0], operation_id: ID }]))).toBe(
      false,
    );
  });

  it("shows a reason only when the system wrote it, and only as a code", () => {
    const event = cms.events[0];
    expect(ok(set(cms, ["events"], [{ ...event, reason: "changed_my_mind" }]))).toBe(false);
    expect(ok(set(cms, ["events"], [{ ...event, actor: { kind: "agent" }, reason: "x" }]))).toBe(
      false,
    );
    expect(
      ok(set(cms, ["events"], [{ ...event, actor: { kind: "system" }, reason: "Free text" }])),
    ).toBe(false);
  });

  it("takes an https link to the target host only, with no userinfo, query or fragment", () => {
    for (const link of [
      "http://blog.example.com/hello/",
      "https://other.example.com/hello/",
      "https://blog.example.com/hello/?utm=1",
      "https://blog.example.com/hello/#top",
      "https://user:pw@blog.example.com/hello/",
      "https://localhost/hello/",
    ])
      expect(ok(set(cms, ["target", "link"], link)), link).toBe(false);
    expect(
      ok(
        set(
          cms,
          ["verification", "checks"],
          [
            { ...cms.verification.checks[0], url: "https://blog.example.com/a?b=1" },
            cms.verification.checks[1],
          ],
        ),
      ),
    ).toBe(false);
  });

  it("is only the state of a published, verified action", () => {
    expect(ok(set(cms, ["authorization", "status"], "PENDING"))).toBe(false);
    expect(ok(set(cms, ["authorization", "approval", "decision"], "reject"))).toBe(false);
    expect(ok(set(cms, ["execution", "status"], "UNKNOWN"))).toBe(false);
    expect(ok(set(cms, ["verification", "status"], "FAILED"))).toBe(false);
    expect(ok(set(cms, ["execution", "attempts"], []))).toBe(false);
  });

  it("keeps money as strings of micro-units (hard rule 1)", () => {
    expect(ok(set(cms, ["cost", "total"], { state: "known", amount_micros: 0 }))).toBe(false);
  });

  // Review of C4 at 16e81ea2, blocking 1: the public line keeps the rules of `CostLineV1` on its
  // three fields, and the total those of `CostV1`.
  const pendingLine = { kind: "action", cost_status: "PENDING", amount: { state: "pending" } };
  const withLines = (lines: unknown[], total: unknown) =>
    set(cms, ["cost"], { currency: "USD", lines, total });

  it("never shows a pending cost as a known 0 (hard rule 7)", () => {
    expect(ok(withLines([pendingLine], { state: "pending", known_micros: "0" }))).toBe(true);
    for (const cost_status of ["PENDING", "RESERVED"])
      expect(
        ok(
          withLines(
            [
              {
                ...pendingLine,
                cost_status,
                amount: { state: "known", amount_micros: "0", basis: "server_cap" },
              },
            ],
            { state: "known", amount_micros: "0" },
          ),
        ),
        cost_status,
      ).toBe(false);
  });

  it("takes only a cost status of the receipt and a total pending exactly when a line is", () => {
    expect(
      ok(
        withLines([{ ...pendingLine, cost_status: "SPENT" }], {
          state: "pending",
          known_micros: "0",
        }),
      ),
    ).toBe(false);
    expect(ok(withLines([pendingLine], { state: "known", amount_micros: "0" }))).toBe(false);
    const metered = {
      kind: "action",
      cost_status: "METERED",
      amount: { state: "known", amount_micros: "5", basis: "customer_reported" },
    };
    expect(ok(withLines([metered], { state: "known", amount_micros: "5" }))).toBe(true);
    expect(ok(withLines([metered], { state: "known", amount_micros: "4" }))).toBe(false);
    expect(ok(withLines([metered], { state: "pending", known_micros: "5" }))).toBe(false);
  });
});

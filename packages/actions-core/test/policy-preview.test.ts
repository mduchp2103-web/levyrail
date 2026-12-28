// Policy preview (docs/debut/f5-sandbox-replay-spec.md §2, §6; api-spec §4.5a). Pure: the
// two-tenant tests are with the read and the route.
import { describe, expect, it } from "vitest";
import {
  type PreviewAction,
  actionSnapshot,
  evaluatePolicy,
  evaluateStored,
  policyInputFor,
  previewPolicy,
} from "../src/index.js";

const ORG = "0190a000-0000-7000-8000-000000000001";
const AGENT = "0190a000-0000-7000-8000-000000000002";
const generic = (url: string, micros: string, type = "http.request") =>
  actionSnapshot({
    action_type: type,
    execution_mode: "delegated",
    org_id: ORG,
    agent_id: AGENT,
    payload_schema: "levyrail.http_request.v1",
    payload: { method: "POST", url },
    target: { host: new URL(url).host, url },
    estimate: {
      state: "known",
      amount_micros: micros,
      currency: "USD",
      basis: "customer_estimate",
    },
    expires_at: "2027-03-11T00:00:00.000Z",
  }).snapshot;

const draft = {
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [
    {
      id: "small-ok",
      effect: "ALLOW",
      when: {
        action_type: ["http.request"],
        estimated_cost: { currency: "USD", lte_micros: "500000" },
      },
    },
    { id: "no-admin", effect: "DENY", when: { target: { hosts: ["admin.example.com"] } } },
    {
      id: "night",
      effect: "REQUIRE_APPROVAL",
      when: { time_utc: { days: ["wed"], from: "22:00", to: "23:00" } },
    },
  ],
};
// Wednesday 2027-03-10.
const NOON = new Date("2027-03-10T12:00:00Z");
const NIGHT = new Date("2027-03-10T22:30:00Z");
const id = (n: number) => `0190a000-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`;

const A: PreviewAction[] = [
  {
    action_id: id(1),
    type: "http.request",
    created_at: NOON,
    sandbox: false,
    decision_then: "REQUIRE_APPROVAL",
    subject: { kind: "generic", snapshot: generic("https://api.example.com/v1/x", "400000") },
  },
  {
    action_id: id(2),
    type: "http.request",
    created_at: NIGHT,
    sandbox: false,
    decision_then: "ALLOW",
    subject: { kind: "generic", snapshot: generic("https://api.example.com/v1/x", "400000") },
  },
  {
    action_id: id(3),
    type: "http.request",
    created_at: NOON,
    sandbox: false,
    decision_then: "ALLOW",
    subject: { kind: "generic", snapshot: generic("https://admin.example.com/x", "1") },
  },
  {
    action_id: id(4),
    type: "cms.publish_post",
    created_at: NOON,
    sandbox: false,
    decision_then: "REQUIRE_APPROVAL",
    subject: { kind: "managed_cms", site_base_url: "https://admin.example.com" },
  },
  {
    action_id: id(5),
    type: "cms.publish_post",
    created_at: NOON,
    sandbox: false,
    decision_then: "REQUIRE_APPROVAL",
    subject: { kind: "managed_cms", site_base_url: "https://blog.example.org" },
  },
  {
    action_id: id(6),
    type: "http.request",
    created_at: NOON,
    sandbox: false,
    decision_then: "ALLOW",
    subject: { kind: "generic", snapshot: { schema: "levyrail.action.v9", action_type: "x.y" } },
  },
];

describe("policyInputFor: one rebuild for propose and preview", () => {
  it("a generic action: type, target and estimate come from the stored snapshot", () => {
    const snapshot = generic("https://api.example.com/v1/x", "400000");
    expect(policyInputFor({ kind: "generic", snapshot }, NOON)).toEqual({
      action_type: "http.request",
      estimate: snapshot.estimate,
      target: snapshot.target,
      now: NOON,
    });
  });

  it("a managed CMS action: no fee, and the target is the site's base URL", () => {
    expect(
      policyInputFor({ kind: "managed_cms", site_base_url: "https://blog.example.org:8443" }, NOON),
    ).toEqual({
      action_type: "cms.publish_post",
      estimate: { state: "not_applicable", note: "no_per_publish_fee" },
      target: { host: "blog.example.org:8443", url: "https://blog.example.org:8443" },
      now: NOON,
    });
    // A base URL that does not parse gives no target: target conditions read against the caller.
    expect(policyInputFor({ kind: "managed_cms", site_base_url: "not a url" }, NOON)?.target).toBe(
      null,
    );
  });

  it("the undo of a publish is its own type: a rule on one CMS type never decides the other", () => {
    const site = "https://blog.example.org";
    const undo = {
      kind: "managed_cms",
      site_base_url: site,
      action_type: "cms.unpublish_post",
    } as const;
    expect(policyInputFor(undo, NOON)?.action_type).toBe("cms.unpublish_post");
    const doc = {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [{ id: "no-undo", effect: "DENY", when: { action_type: ["cms.unpublish_post"] } }],
    };
    expect(evaluateStored(doc, undo, NOON)).toEqual({
      decision: "DENY",
      reason: "rule",
      matched_rules: ["no-undo"],
    });
    expect(evaluateStored(doc, { kind: "managed_cms", site_base_url: site }, NOON).decision).toBe(
      "REQUIRE_APPROVAL",
    );
  });

  it("an undo is never ALLOW in the preview, as when it is proposed (F14-17)", () => {
    const allow = {
      schema: "levyrail.policy.v1",
      default: "DENY",
      rules: [{ id: "all", effect: "ALLOW", when: { action_type: ["cms.*", "http.*"] } }],
    };
    const deny = { ...allow, rules: [{ ...allow.rules[0], effect: "DENY" }] };
    const site = { kind: "managed_cms", site_base_url: "https://blog.example.org" } as const;
    const delegated = generic("https://a.example.com/", "1");
    const undone = {
      ...delegated,
      undo: {
        undoes_action_id: id(1),
        original_snapshot_hash: "a".repeat(64),
        target_state: { object_id: "1", object_status: null },
        summary: null,
      },
    };
    const row = (n: number, subject: PreviewAction["subject"]): PreviewAction => ({
      action_id: id(n),
      type: "any",
      created_at: NOON,
      sandbox: false,
      decision_then: "REQUIRE_APPROVAL",
      subject,
    });
    const rows = [
      row(1, { ...site, action_type: "cms.unpublish_post" }),
      row(2, { kind: "generic", snapshot: undone }),
      row(3, { ...site, action_type: "cms.publish_post" }),
      row(4, { kind: "generic", snapshot: delegated }),
    ];
    const got = previewPolicy(allow, rows);
    expect(got.data.map((d) => d.decision_draft)).toEqual([
      "REQUIRE_APPROVAL",
      "REQUIRE_APPROVAL",
      "ALLOW",
      "ALLOW",
    ]);
    expect(got.data.every((d) => d.matched_rule_ids.join() === "all")).toBe(true);
    expect(got.require_approval_net).toBe(-2);
    expect(previewPolicy(deny, rows).data.every((d) => d.decision_draft === "DENY")).toBe(true);
  });

  it.each([
    ["another schema", { ...generic("https://a.example.com/", "1"), schema: "levyrail.action.v2" }],
    ["a bad type", { ...generic("https://a.example.com/", "1"), action_type: "HTTP" }],
    ["a number as money", { ...generic("https://a.example.com/", "1"), estimate: { state: "known", amount_micros: 1, currency: "USD", basis: "customer_estimate" } }], // prettier-ignore
    ["a target without url", { ...generic("https://a.example.com/", "1"), target: { host: "a" } }],
    ["not an object", "snapshot"],
    ["null", null],
  ])("a stored snapshot that cannot be read is null, never a guess: %s", (_n, snapshot) => {
    expect(policyInputFor({ kind: "generic", snapshot }, NOON)).toBe(null);
  });

  it("evaluateStored: an unreadable action is DENY policy_unreadable; no policy stays no_policy", () => {
    const bad = { kind: "generic", snapshot: null } as const;
    expect(evaluateStored(draft, bad, NOON)).toEqual({
      decision: "DENY",
      reason: "policy_unreadable",
      matched_rules: [],
    });
    expect(evaluateStored(null, bad, NOON).reason).toBe("no_policy");
    const ok = { kind: "generic", snapshot: generic("https://api.example.com/", "1") } as const;
    expect(evaluateStored(draft, ok, NOON)).toEqual(
      evaluatePolicy(draft, policyInputFor(ok, NOON) as NonNullable<ReturnType<typeof policyInputFor>>), // prettier-ignore
    );
  });
});

describe("previewPolicy", () => {
  const p = previewPolicy(draft, A);

  it("every row equals evaluatePolicy over policyInputFor at the action's own created_at", () => {
    expect(p.data.map((r) => r.action_id)).toEqual(A.map((a) => a.action_id));
    for (const [i, a] of A.entries()) {
      const row = p.data[i];
      const input = policyInputFor(a.subject, a.created_at);
      if (input === null) {
        expect(row).toMatchObject({ decision_draft: "unreadable", matched_rule_ids: [] });
        continue;
      }
      const want = evaluatePolicy(draft, input);
      expect(row).toEqual({
        action_id: a.action_id,
        type: a.type,
        created_at: a.created_at,
        sandbox: false,
        decision_then: a.decision_then,
        decision_draft: want.decision,
        matched_rule_ids: want.matched_rules,
      });
    }
  });

  it("decides the fixture as a person would read the draft", () => {
    expect(p.data.map((r) => [r.decision_draft, r.matched_rule_ids])).toEqual([
      ["ALLOW", ["small-ok"]],
      // The same request at 22:30: the time rule also matches, and the stricter effect wins.
      ["REQUIRE_APPROVAL", ["small-ok", "night"]],
      ["DENY", ["small-ok", "no-admin"]],
      // Managed: the target is the site, so the host rule reaches it.
      ["DENY", ["no-admin"]],
      ["REQUIRE_APPROVAL", []],
      ["unreadable", []],
    ]);
  });

  it("an unreadable action is reported, not skipped, and is never counted as a decision", () => {
    expect(p.data).toHaveLength(A.length);
    expect(p.totals).toContainEqual({ then: "ALLOW", draft: "unreadable", count: 1 });
  });

  it("totals: only pairs above 0, in a fixed order, summing to the rows", () => {
    expect(p.totals).toEqual([
      { then: "ALLOW", draft: "REQUIRE_APPROVAL", count: 1 },
      { then: "ALLOW", draft: "DENY", count: 1 },
      { then: "ALLOW", draft: "unreadable", count: 1 },
      { then: "REQUIRE_APPROVAL", draft: "ALLOW", count: 1 },
      { then: "REQUIRE_APPROVAL", draft: "REQUIRE_APPROVAL", count: 1 },
      { then: "REQUIRE_APPROVAL", draft: "DENY", count: 1 },
    ]);
    expect(p.totals.reduce((n, t) => n + t.count, 0)).toBe(A.length);
  });

  it("the net change of REQUIRE_APPROVAL counts moves in and out, and may be negative", () => {
    // Then: 3 (ids 1, 4, 5). Draft: 2 (ids 2, 5).
    expect(p.require_approval_net).toBe(-1);
    const stricter = { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] };
    // Then 3; under the draft the five readable ones.
    expect(previewPolicy(stricter, A).require_approval_net).toBe(2);
    expect(previewPolicy(draft, [])).toEqual({ data: [], totals: [], require_approval_net: 0 });
  });

  it("a draft this code cannot read makes every row unreadable, never ALLOW", () => {
    const rows = previewPolicy({ schema: "levyrail.policy.v0" }, A).data;
    expect(rows.every((r) => r.decision_draft === "unreadable")).toBe(true);
  });
});

// LEV-014: the public schema of the policy document and its versions (docs/api-spec-v1.md §4.5).
// An ALLOW rule decides without a person, so the cases below are the ways a rule could be
// broader than it reads. Every negative case changes one part of a valid example, so it can only
// fail for the reason its name gives; each has a counter-case that must pass.
import {
  PolicyDocument,
  PolicyVersion,
  PublishPolicyRequest,
  PublishPolicyResponse,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const T = "2026-12-10T10:00:00Z";
const HASH = "a".repeat(64);

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;

// The example of ADR-008 §2.3.
const policy = {
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [
    {
      id: "small-http",
      effect: "ALLOW",
      when: {
        action_type: ["http.request", "cms.*"],
        estimated_cost: { currency: "USD", lte_micros: "500000" },
        target: { hosts: ["api.example.com", "*.example.org"] },
        time_utc: { days: ["mon", "tue", "wed", "thu", "fri"], from: "08:00", to: "18:00" },
      },
    },
  ],
};
const rule = policy.rules[0] as (typeof policy.rules)[number];

const parse = (over: object) => ok(PolicyDocument, { ...policy, ...over });
const withRule = (r: object) => parse({ rules: [r] });
const cond = (over: object) => withRule({ ...rule, when: { ...rule.when, ...over } });
const deny = (when?: object) => withRule({ id: "d", effect: "DENY", ...(when ? { when } : {}) });
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("request and answer shapes", () => {
  it("PublishPolicyRequest accepts the example and refuses a principal or unknown field", () => {
    expect(ok(PublishPolicyRequest, { document: policy })).toBe(true);
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "extra"])
      expect(ok(PublishPolicyRequest, { document: policy, [field]: ID }), field).toBe(false);
    expect(ok(PublishPolicyRequest, {})).toBe(false);
  });

  it("answers a publish with the version, the hash and a UTC time", () => {
    const answer = { version: 4, document_hash: HASH, created_at: T };
    expect(ok(PublishPolicyResponse, answer)).toBe(true);
    for (const bad of [0, -1, 1.5, "4", null])
      expect(ok(PublishPolicyResponse, { ...answer, version: bad }), String(bad)).toBe(false);
    expect(ok(PublishPolicyResponse, { ...answer, document_hash: "abc" })).toBe(false);
    expect(ok(PublishPolicyResponse, { ...answer, created_at: "yesterday" })).toBe(false);
    expect(ok(PublishPolicyResponse, { ...answer, created_at: "2026-12-10T17:00:00+07:00" })).toBe(
      false,
    );
    expect(ok(PublishPolicyResponse, { ...answer, extra: 1 })).toBe(false);
  });

  it("answers GET /v1/policy with a null version when the org has none", () => {
    const active = { version: 3, document_hash: HASH, created_at: T, document: policy };
    expect(ok(PolicyVersion, { version: null })).toBe(true);
    expect(ok(PolicyVersion, active)).toBe(true);
    expect(ok(PolicyVersion, { ...active, version: 0 })).toBe(false);
    expect(ok(PolicyVersion, { version: null, document: policy })).toBe(false);
    expect(ok(PolicyVersion, { ...active, document: { ...policy, default: "ALLOW" } })).toBe(false);
    expect(ok(PolicyVersion, { ...active, created_at: "2026-12-10T17:00:00+07:00" })).toBe(false);
    expect(ok(PolicyVersion, { ...active, org_id: ID })).toBe(false);
    expect(ok(PolicyVersion, { ...active, document: { ...policy, extra: 1 } })).toBe(false);
  });
});

describe("policy document", () => {
  it("accepts the ADR-008 example, rules that restrict without `when`, and an empty rule list", () => {
    expect(parse({})).toBe(true);
    expect(deny()).toBe(true);
    expect(deny({})).toBe(true);
    expect(withRule({ id: "r", effect: "REQUIRE_APPROVAL" })).toBe(true);
    expect(parse({ rules: [] })).toBe(true);
    expect(parse({ default: "DENY" })).toBe(true);
  });

  it("refuses a default of ALLOW, another schema, an unknown key, and over 100 rules", () => {
    expect(parse({ default: "ALLOW" })).toBe(false);
    expect(parse({ schema: "levyrail.policy.v2" })).toBe(false);
    expect(parse({ priority: 1 })).toBe(false);
    const many = (n: number) => range(1, n).map((i) => ({ ...rule, id: `r${String(i)}` }));
    expect(parse({ rules: many(100) })).toBe(true);
    expect(parse({ rules: many(101) })).toBe(false);
  });

  it("refuses an ALLOW rule that does not name an action type (ADR-008 §2.3)", () => {
    const allow = (when?: object) =>
      withRule({ id: "a", effect: "ALLOW", ...(when === undefined ? {} : { when }) });
    expect(allow()).toBe(false);
    expect(allow({})).toBe(false);
    expect(allow({ target: { hosts: ["a.example"] } })).toBe(false);
    expect(allow({ estimated_cost: { currency: "USD" } })).toBe(false);
    expect(allow({ time_utc: { days: ["mon"], from: "08:00", to: "18:00" } })).toBe(false);
    expect(allow({ action_type: ["http.request"] })).toBe(true);
    // DENY and REQUIRE_APPROVAL narrow nothing away and may stand without a type.
    expect(deny({ target: { hosts: ["a.example"] } })).toBe(true);
    // The stored document is parsed by this same schema, so a bad one is unreadable, not allowed.
    const bad = { ...policy, rules: [{ id: "a", effect: "ALLOW", when: {} }] };
    expect(ok(PublishPolicyRequest, { document: bad })).toBe(false);
    const stored = { version: 1, document_hash: HASH, created_at: T, document: bad };
    expect(ok(PolicyVersion, stored)).toBe(false);
  });

  it("refuses two rules with one id: a receipt cites rules by id", () => {
    expect(parse({ rules: [rule, { ...rule, id: "other" }] })).toBe(true);
    expect(parse({ rules: [rule, { id: rule.id, effect: "DENY" }] })).toBe(false);
  });

  it("is strict inside a rule and inside every condition, and drops no key", () => {
    expect(parse({ rules: [{ ...rule, priority: 1 }] })).toBe(false);
    expect(cond({ geo: "EU" })).toBe(false);
    expect(cond({ estimated_cost: { currency: "USD", lte_micros: "1", note: "x" } })).toBe(false);
    expect(cond({ target: { hosts: ["a.example.com"], port: 443 } })).toBe(false);
    const win = { days: ["mon"], from: "08:00", to: "18:00" };
    expect(cond({ time_utc: { ...win, tz: "UTC" } })).toBe(false);
    // An own `__proto__` key (JSON.parse makes one) is refused, never silently dropped.
    const proto = (o: object): object =>
      JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(o).slice(1)}`) as object;
    expect(ok(PolicyDocument, proto(policy))).toBe(false);
    expect(parse({ rules: [proto(rule)] })).toBe(false);
    expect(cond({ target: proto({ hosts: ["a.example.com"] }) })).toBe(false);
  });

  it("holds cost thresholds as canonical strings with a currency, and a range that can match", () => {
    const cost = (over: object) => cond({ estimated_cost: { currency: "USD", ...over } });
    expect(cost({ lte_micros: "500000", gte_micros: "0" })).toBe(true);
    expect(cost({ lte_micros: "5", gte_micros: "5" })).toBe(true);
    expect(cost({ gte_micros: "1000" })).toBe(true);
    // A cost condition that names no bound matches every amount in that currency: on an ALLOW
    // rule it reads as "small requests" and allows them all (C4 review of #229).
    expect(cost({})).toBe(false);
    expect(cond({ estimated_cost: { currency: "USD" } })).toBe(false);
    const allowCostOnly = { id: "a", effect: "ALLOW", when: { action_type: ["http.request"] } };
    const costOnly = {
      ...allowCostOnly,
      when: { ...allowCostOnly.when, estimated_cost: { currency: "USD" } },
    };
    expect(withRule(costOnly)).toBe(false);
    const bounded = {
      ...costOnly,
      when: { ...costOnly.when, estimated_cost: { currency: "USD", lte_micros: "1" } },
    };
    expect(withRule(bounded)).toBe(true);
    for (const bad of [500000, "-1", "05", "1e3", "9".repeat(31), "", " 1"]) {
      expect(cost({ lte_micros: bad }), `lte ${String(bad)}`).toBe(false);
      expect(cost({ gte_micros: bad }), `gte ${String(bad)}`).toBe(false);
    }
    expect(cost({ lte_micros: "5", gte_micros: "6" })).toBe(false); // matches nothing
    expect(cond({ estimated_cost: { lte_micros: "1" } })).toBe(false);
    expect(cost({ currency: "usd", lte_micros: "1" })).toBe(false);
  });

  it("takes an action type as an exact type or <domain>.* and nothing else", () => {
    const types = (action_type: unknown) => cond({ action_type });
    for (const good of [["http.request"], ["cms.*"], ["custom.send_invoice_email", "social.*"]])
      expect(types(good), JSON.stringify(good)).toBe(true);
    const bad = [["*"], ["*.*"], ["cms.**"], ["cms.*x"], ["cms.*.x"], ["CMS.post"], ["Cms.post"]];
    bad.push(["cms."], ["a.b.c"], [], [`${"d".repeat(33)}.x`]);
    for (const b of bad) expect(types(b), JSON.stringify(b)).toBe(false);
    expect(types("http.request")).toBe(false);
    // On a DENY rule an empty list is not shadowed by the ALLOW check: it must be refused alone.
    expect(deny({ action_type: [] })).toBe(false);
    expect(deny({ action_type: ["cms.*"] })).toBe(true);
  });

  it("takes a host as lower-case labels, exact or *.suffix with two labels, nothing else", () => {
    const hosts = (h: unknown) => cond({ target: { hosts: h } });
    for (const good of ["api.example.com", "*.example.org", "localhost", "127.0.0.1", "*.co.uk"])
      expect(hosts([good]), good).toBe(true);
    const bad = ["*.com", "*.1", "*.", "*example.org", "*.*.x", "a.*.x", "API.example.com", "a b"];
    bad.push("a..b", "a.b.", "a-.example.com", "-a.example.com", "a_b.example.com");
    bad.push("x.example:443", "", `${"a".repeat(64)}.example.com`);
    for (const b of bad) expect(hosts([b]), b).toBe(false);
    expect(hosts([])).toBe(false);
    const label = (n: number) => "a".repeat(n);
    const host = [label(63), label(63), label(63), label(61)].join("."); // 253 characters
    expect(host).toHaveLength(253);
    expect(hosts([host])).toBe(true);
    expect(hosts([`${host}a`])).toBe(false);
  });

  it("takes a URL prefix as scheme://host[:port]/path and nothing the server would drop", () => {
    const prefix = (u: unknown) => cond({ target: { url_prefixes: u } });
    const good = ["https://api.example.com/v1/", "http://localhost:8080/a/b", "https://x.example"];
    good.push(
      "https://x.example:443/",
      "https://x.example/.well-known/x",
      "https://x.example/v1.2/a",
    );
    for (const g of good) expect(prefix([g]), g).toBe(true);
    const bad = ["https://good.example@evil.example/", "https://x.example/?admin=false"];
    bad.push("https://x.example/v1#frag", "https:///path", "https://*.example.com/");
    bad.push("https://x.example\\@good.example/", "https://a.example/ x", "https://a.example/\t");
    bad.push(`https://x.example/${String.fromCodePoint(0x200b)}`, "https://x.example/a/../b");
    bad.push("https://x.example/..", "https://x.example/./a", "https://x.example/%2e%2e/a");
    bad.push("https://x.example/a%2Fb", "https://x.example/a%5cb", "https://API.example.com/");
    bad.push("HTTPS://x.example/", "ftp://x.example/", "api.example.com/v1", "", "https://");
    bad.push("https://x.example:/", "https://x.example:99999999/");
    for (const b of bad) expect(prefix([b]), JSON.stringify(b)).toBe(false);
    expect(prefix([])).toBe(false);
    // A port outside 1-65535 can never match: on a DENY rule that is a silent hole (C2 review).
    for (const b of [
      "https://a.com:99999/x",
      "https://a.com:0/x",
      "https://a.com:65536/",
      "https://a.com:08080/",
    ])
      expect(prefix([b]), b).toBe(false);
    for (const g of [
      "https://a.com:1/",
      "https://a.com:8443/x",
      "https://a.com:65535/",
      "http://a.com:80",
    ])
      expect(prefix([g]), g).toBe(true);
    // A percent-escape is a percent sign and two hex digits, or it is refused: parsers disagree on
    // the rest, so one side would match something the other does not.
    for (const b of [
      "https://a.com/%zz",
      "https://a.com/%2",
      "https://a.com/a%",
      "https://a.com/%",
      "https://a.com/%%20",
      "https://a.com/%g1",
    ])
      expect(prefix([b]), b).toBe(false);
    for (const g of [
      "https://a.com/a%20b",
      "https://a.com/%E2%82%AC",
      "https://a.com/a%2Cb",
      "https://a.com/%e2%82%ac",
    ])
      expect(prefix([g]), g).toBe(true);
    // An empty path segment ("//") would need its own normalisation rule on both sides: refused.
    for (const b of ["https://a.com//admin", "https://a.com/a//b", "https://a.com//"])
      expect(prefix([b]), b).toBe(false);
    for (const g of ["https://a.com/", "https://a.com/a/", "https://a.com/a/b/c"])
      expect(prefix([g]), g).toBe(true);
    const long = `https://x.example/${"a".repeat(2030)}`;
    expect(long).toHaveLength(2048);
    expect(prefix([long])).toBe(true);
    expect(prefix([`${long}a`])).toBe(false);
  });

  it("needs a target to name hosts or URL prefixes: `target: {}` would read as restricted", () => {
    expect(cond({ target: {} })).toBe(false);
    expect(cond({ target: { hosts: ["a.example.com"] } })).toBe(true);
    expect(cond({ target: { url_prefixes: ["https://a.example.com/"] } })).toBe(true);
  });

  it("takes a UTC window of whole minutes on distinct days, which may wrap midnight", () => {
    const win = (over: object) =>
      cond({ time_utc: { days: ["sat"], from: "22:00", to: "06:00", ...over } });
    expect(win({})).toBe(true);
    for (const bad of ["24:00", "8:00", "08:60", "08:00:00", "", "25:99"]) {
      expect(win({ from: bad }), `from ${bad}`).toBe(false);
      expect(win({ to: bad }), `to ${bad}`).toBe(false);
    }
    expect(win({ from: "08:00", to: "08:00" })).toBe(false); // empty or all day: undefined
    const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    expect(win({ days })).toBe(true);
    expect(win({ days: [...days, "mon"] })).toBe(false);
    expect(win({ days: ["mon", "mon"] })).toBe(false);
    expect(win({ days: [] })).toBe(false);
    expect(win({ days: ["monday"] })).toBe(false);
  });

  it("takes a rule id and an effect in their fixed forms", () => {
    for (const id of ["small-http", "r1", "a_b-c"])
      expect(withRule({ ...rule, id }), id).toBe(true);
    for (const id of ["", "Small", "-x", "a b", "x".repeat(65)])
      expect(withRule({ ...rule, id }), id).toBe(false);
    for (const effect of ["DENY", "REQUIRE_APPROVAL"])
      expect(withRule({ id: "r", effect }), effect).toBe(true);
    for (const bad of ["MAYBE", "allow", "", "REQUIRE"])
      expect(withRule({ id: "r", effect: bad }), bad).toBe(false);
  });
});

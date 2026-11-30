// The policy evaluator (docs/lev-012/spec-policy-evaluator.md; ADR-008 §2.3, §5 tests 4 and 6).
// Pure: no database and no tenant at this level (the two-tenant tests are with the wiring, A6.2).
import { describe, expect, it } from "vitest";
import { type Estimate, type PolicyInput, evaluatePolicy } from "../src/index.js";

type Effect = "ALLOW" | "DENY" | "REQUIRE_APPROVAL";
interface Rule {
  id: string;
  effect: Effect;
  when?: Record<string, unknown>;
}
const doc = (rules: Rule[], dflt: "REQUIRE_APPROVAL" | "DENY" = "REQUIRE_APPROVAL") => ({
  schema: "levyrail.policy.v1",
  default: dflt,
  rules,
});
const usd = (amount: string): Estimate => ({
  state: "known",
  amount_micros: amount,
  currency: "USD",
  basis: "customer_estimate",
});
// Wednesday 2027-03-10 12:00:30 UTC.
const NOON = new Date("2027-03-10T12:00:30Z");
const input = (o: Partial<PolicyInput> = {}): PolicyInput => ({
  action_type: "http.request",
  estimate: usd("400000"),
  target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
  now: NOON,
  ...o,
});
/** The target an adapter gives: the URL and its host, with a non-default port (LEV-013 §4). */
const at = (url: string): PolicyInput["target"] => ({ host: new URL(url).host, url });
const HTTP = { action_type: ["http.request"] };
/** The decision of one rule with this effect and condition; "default" when it did not match. */
const one = (effect: Effect, when: Record<string, unknown>, i: PolicyInput) => {
  const r = evaluatePolicy(doc([{ id: "r", effect, when }]), i);
  return r.reason === "rule" ? r.decision : r.reason;
};
/** A condition on an ALLOW rule (with the mandatory action type): does it match? */
const allows = (when: Record<string, unknown>, i: PolicyInput = input()) =>
  one("ALLOW", { ...HTTP, ...when }, i) === "ALLOW";

describe("evaluatePolicy", () => {
  it("no policy is REQUIRE_APPROVAL with reason no_policy", () => {
    expect(evaluatePolicy(null, input())).toEqual({
      decision: "REQUIRE_APPROVAL",
      reason: "no_policy",
      matched_rules: [],
    });
  });

  it("no matching rule gives the document's default, for both defaults", () => {
    const rules: Rule[] = [{ id: "cms", effect: "ALLOW", when: { action_type: ["cms.publish"] } }];
    expect(evaluatePolicy(doc(rules), input())).toEqual({
      decision: "REQUIRE_APPROVAL",
      reason: "default",
      matched_rules: [],
    });
    expect(evaluatePolicy(doc(rules, "DENY"), input())).toEqual({
      decision: "DENY",
      reason: "default",
      matched_rules: [],
    });
    expect(evaluatePolicy(doc([]), input()).reason).toBe("default");
  });

  it("action type: exact, or the whole domain with <domain>.*", () => {
    expect(allows({})).toBe(true);
    expect(one("ALLOW", { action_type: ["cms.publish", "http.request"] }, input())).toBe("ALLOW");
    expect(one("ALLOW", { action_type: ["http.*"] }, input())).toBe("ALLOW");
    expect(one("ALLOW", { action_type: ["cms.*"] }, input())).toBe("default");
    expect(one("ALLOW", { action_type: ["http.requests"] }, input())).toBe("default");
    // The domain is compared whole: cms.* is not cmsx.publish, and http.* is not http_x.get.
    expect(one("ALLOW", { action_type: ["cms.*"] }, input({ action_type: "cmsx.publish" }))).toBe(
      "default",
    );
    expect(one("ALLOW", { action_type: ["http.*"] }, input({ action_type: "http_x.get" }))).toBe(
      "default",
    );
    expect(one("DENY", { action_type: ["cms.*"] }, input({ action_type: "cms.publish" }))).toBe(
      "DENY",
    );
  });

  it("a rule without `when` matches every action", () => {
    expect(evaluatePolicy(doc([{ id: "all", effect: "DENY" }]), input())).toEqual({
      decision: "DENY",
      reason: "rule",
      matched_rules: ["all"],
    });
    expect(one("REQUIRE_APPROVAL", {}, input())).toBe("REQUIRE_APPROVAL");
  });

  it("estimated cost: inclusive bounds, compared as integers of any size", () => {
    const cost = (c: Record<string, string>, amount: string) =>
      allows({ estimated_cost: { currency: "USD", ...c } }, input({ estimate: usd(amount) }));
    expect(cost({ lte_micros: "500000" }, "500000")).toBe(true);
    expect(cost({ lte_micros: "500000" }, "500001")).toBe(false);
    expect(cost({ lte_micros: "500000" }, "0")).toBe(true);
    expect(cost({ gte_micros: "500000" }, "500000")).toBe(true);
    expect(cost({ gte_micros: "500000" }, "499999")).toBe(false);
    expect(cost({ gte_micros: "10", lte_micros: "20" }, "15")).toBe(true);
    expect(cost({ gte_micros: "10", lte_micros: "20" }, "21")).toBe(false);
    expect(cost({ gte_micros: "10", lte_micros: "20" }, "9")).toBe(false);
    // Above 2^53: 9007199254740993 and 9007199254740992 are the same JS number.
    expect(cost({ lte_micros: "9007199254740992" }, "9007199254740993")).toBe(false);
    expect(cost({ gte_micros: "9007199254740993" }, "9007199254740992")).toBe(false);
    expect(cost({ lte_micros: "9223372036854775807" }, "9223372036854775807")).toBe(true);
  });

  it("hosts: exact or *.suffix on a label boundary, lower case", () => {
    const host = (patterns: string[], h: string) =>
      allows({ target: { hosts: patterns } }, input({ target: { host: h, url: `https://${h}/` } }));
    expect(host(["api.example.com"], "api.example.com")).toBe(true);
    expect(host(["api.example.com"], "API.Example.COM")).toBe(true);
    expect(host(["api.example.com"], "example.com")).toBe(false);
    expect(host(["api.example.com"], "x.api.example.com")).toBe(false);
    expect(host(["*.example.org"], "a.example.org")).toBe(true);
    expect(host(["*.example.org"], "a.b.example.org")).toBe(true);
    expect(host(["*.example.org"], "example.org")).toBe(false);
    expect(host(["*.example.org"], "badexample.org")).toBe(false);
    expect(host(["*.example.org"], "example.org.evil.test")).toBe(false);
    expect(host(["one.test", "*.example.org"], "a.example.org")).toBe(true);
  });

  it("URL prefixes: scheme, host, port and path on a segment boundary", () => {
    const url = (prefixes: string[], u: string) =>
      allows({ target: { url_prefixes: prefixes } }, input({ target: at(u) }));
    const V1 = ["https://api.example.com/v1"];
    expect(url(V1, "https://api.example.com/v1")).toBe(true);
    expect(url(V1, "https://api.example.com/v1/")).toBe(true);
    expect(url(V1, "https://api.example.com/v1/orders/7")).toBe(true);
    expect(url(V1, "https://api.example.com/v10")).toBe(false);
    expect(url(V1, "https://api.example.com/v1x/orders")).toBe(false);
    expect(url(V1, "https://api.example.com/V1")).toBe(false);
    expect(url(V1, "https://api.example.com/")).toBe(false);
    expect(url(V1, "http://api.example.com/v1")).toBe(false);
    expect(url(V1, "https://evil.example.com/v1")).toBe(false);
    expect(url(V1, "https://api.example.com.evil.test/v1")).toBe(false);
    // A trailing slash on the prefix changes nothing.
    expect(url(["https://api.example.com/v1/"], "https://api.example.com/v1")).toBe(true);
    expect(url(["https://api.example.com/v1/"], "https://api.example.com/v10")).toBe(false);
    // The root prefix, with and without the slash, matches every path of that origin.
    expect(url(["https://api.example.com"], "https://api.example.com/anything/at/all")).toBe(true);
    expect(url(["https://api.example.com/"], "https://api.example.com/")).toBe(true);
    // Ports: none means the scheme's default.
    expect(url(V1, "https://api.example.com:443/v1")).toBe(true);
    expect(url(["https://api.example.com:443/v1"], "https://api.example.com/v1")).toBe(true);
    expect(url(V1, "https://api.example.com:8443/v1")).toBe(false);
    expect(url(["https://api.example.com:8443/v1"], "https://api.example.com/v1")).toBe(false);
    expect(url(["https://api.example.com:8443/v1"], "https://api.example.com:8443/v1/x")).toBe(
      true,
    );
    expect(url(["http://api.example.com/v1"], "http://api.example.com:80/v1")).toBe(true);
    // Query and fragment of the target play no part.
    expect(url(V1, "https://api.example.com/v1/x?next=/v2#frag")).toBe(true);
    expect(url(V1, "https://api.example.com/v2?p=/v1")).toBe(false);
    // An encoded slash or dot in the query is not part of the path.
    expect(url(V1, "https://api.example.com/v1/x?next=%2Fv2%2E#a%5Cb")).toBe(true);
    expect(
      url(["https://one.test/a", "https://api.example.com/v1"], "https://api.example.com/v1"),
    ).toBe(true);
  });

  it("a DENY rule on a host or a prefix has no hole: port, trailing dot, encodings, ;params", () => {
    const denied = (when: Record<string, unknown>, target: PolicyInput["target"]) =>
      evaluatePolicy(
        doc([
          { id: "open", effect: "ALLOW", when: HTTP },
          { id: "stop", effect: "DENY", when: { ...HTTP, ...when } },
        ]),
        input({ target }),
      ).decision;
    const host = { target: { hosts: ["api.example.com"] } };
    const wild = { target: { hosts: ["*.example.com"] } };
    const admin = { target: { url_prefixes: ["https://api.example.com/admin"] } };
    // A host entry names the host on every port.
    expect(denied(host, at("https://api.example.com:8443/x"))).toBe("DENY");
    expect(denied(wild, at("https://a.example.com:8443/x"))).toBe("DENY");
    expect(denied(host, at("https://other.example.com:8443/x"))).toBe("ALLOW");
    // The same host written with a trailing dot.
    expect(denied(host, { host: "api.example.com.", url: "https://api.example.com./x" })).toBe(
      "DENY",
    );
    expect(denied(admin, { host: "api.example.com.", url: "https://api.example.com./admin" })).toBe(
      "DENY",
    );
    // An escape of an unreserved character is the character.
    expect(denied(admin, at("https://api.example.com/%61dmin"))).toBe("DENY");
    expect(denied(admin, at("https://api.example.com/%61dmin/users"))).toBe("DENY");
    expect(denied(admin, at("https://api.example.com/adm%69n"))).toBe("DENY");
    expect(
      denied(
        { target: { url_prefixes: ["https://api.example.com/%7Euser"] } },
        at("https://api.example.com/~user/x"),
      ),
    ).toBe("DENY");
    expect(
      denied(
        { target: { url_prefixes: ["https://api.example.com/%61dmin"] } },
        at("https://api.example.com/admin"),
      ),
    ).toBe("DENY");
    // The hex of any other escape compares in either letter case.
    expect(
      denied(
        { target: { url_prefixes: ["https://api.example.com/caf%c3%a9"] } },
        at("https://api.example.com/café"),
      ),
    ).toBe("DENY");
    expect(
      denied(
        { target: { url_prefixes: ["https://api.example.com/a%20b"] } },
        at("https://api.example.com/a%20b/c"),
      ),
    ).toBe("DENY");
    // ;params on a segment, and a % that is not an escape: cannot be compared, so against the caller.
    expect(denied(admin, at("https://api.example.com/admin;x"))).toBe("DENY");
    expect(denied(admin, at("https://api.example.com/admin;x=1/users"))).toBe("DENY");
    expect(denied(admin, at("https://api.example.com/a%zzb"))).toBe("DENY");
    // An encoded % (a server that decodes twice serves /%2561dmin as /admin).
    expect(denied(admin, at("https://api.example.com/%2561dmin/x"))).toBe("DENY");
    expect(denied(admin, at("https://api.example.com/public%25"))).toBe("DENY");
    // Paths that are plainly elsewhere stay allowed.
    expect(denied(admin, at("https://api.example.com/public"))).toBe("ALLOW");
    expect(denied(admin, at("https://api.example.com/%61dminx"))).toBe("ALLOW");
  });

  it("the target's host must be the host of its URL; otherwise it is read against the caller", () => {
    const hosts = { target: { hosts: ["api.example.com"] } };
    const elsewhere = { host: "api.example.com", url: "https://evil.example.net/" };
    expect(one("ALLOW", { ...HTTP, ...hosts }, input({ target: elsewhere }))).toBe("default");
    expect(one("DENY", hosts, input({ target: elsewhere }))).toBe("DENY");
    // A host that leaves the port out, or names another port, is not the URL's host either.
    const noPort = { host: "api.example.com", url: "https://api.example.com:8443/v1" };
    expect(one("ALLOW", { ...HTTP, ...hosts }, input({ target: noPort }))).toBe("default");
    expect(one("ALLOW", { ...HTTP, ...hosts }, input({ target: at(noPort.url) }))).toBe("ALLOW");
    // The same escapes on an ALLOW prefix: decoded ones match, uncomparable ones never do.
    const v1 = { ...HTTP, target: { url_prefixes: ["https://api.example.com/v1"] } };
    expect(one("ALLOW", v1, input({ target: at("https://api.example.com/v%31/orders") }))).toBe(
      "ALLOW",
    );
    expect(one("ALLOW", v1, input({ target: at("https://api.example.com/v1;x/orders") }))).toBe(
      "default",
    );
    expect(one("ALLOW", v1, input({ target: at("https://api.example.com/v1/orders%25") }))).toBe(
      "default",
    );
    expect(one("ALLOW", v1, input({ target: at("https://api.example.com./v1") }))).toBe("default");
  });

  it("time is read in UTC whatever the time zone of the process", () => {
    const before = process.env.TZ;
    try {
      for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC"]) {
        process.env.TZ = tz;
        const wed = { time_utc: { days: ["wed"], from: "11:00", to: "13:00" } };
        expect([tz, allows(wed, input({ now: new Date("2027-03-10T12:00:00Z") }))]).toEqual([
          tz,
          true,
        ]);
        expect([tz, allows(wed, input({ now: new Date("2027-03-10T13:00:00Z") }))]).toEqual([
          tz,
          false,
        ]);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("every result is a fresh object the caller may change", () => {
    const a = evaluatePolicy("nonsense", input());
    (a.matched_rules as string[]).push("x");
    expect(evaluatePolicy("nonsense", input()).matched_rules).toEqual([]);
  });

  it("hosts and URL prefixes in one condition: either one is enough", () => {
    const when = {
      target: { hosts: ["a.example.org"], url_prefixes: ["https://api.example.com/v1"] },
    };
    expect(allows(when, input({ target: at("https://a.example.org/anything") }))).toBe(true);
    expect(allows(when, input({ target: at("https://api.example.com/v1/x") }))).toBe(true);
    expect(allows(when, input({ target: at("https://api.example.com/v2") }))).toBe(false);
    expect(allows(when, input({ target: at("https://b.example.org/v1") }))).toBe(false);
  });

  it("time: from inclusive, to exclusive, UTC, seconds ignored", () => {
    const time = (w: Record<string, unknown>, iso: string) =>
      allows({ time_utc: w }, input({ now: new Date(iso) }));
    const work = { days: ["mon", "tue", "wed", "thu", "fri"], from: "08:00", to: "18:00" };
    expect(time(work, "2027-03-10T08:00:00Z")).toBe(true); // Wednesday
    expect(time(work, "2027-03-10T07:59:59Z")).toBe(false);
    expect(time(work, "2027-03-10T17:59:59.999Z")).toBe(true);
    expect(time(work, "2027-03-10T18:00:00Z")).toBe(false);
    expect(time(work, "2027-03-13T12:00:00Z")).toBe(false); // Saturday
    expect(time(work, "2027-03-14T12:00:00Z")).toBe(false); // Sunday
    expect(time(work, "2027-03-15T12:00:00Z")).toBe(true); // Monday
    // The instant is read in UTC whatever offset it was written with: 01:30+02:00 on Thursday
    // is 23:30 UTC on Wednesday.
    expect(time({ days: ["wed"], from: "23:00", to: "23:59" }, "2027-03-11T01:30:00+02:00")).toBe(
      true,
    );
    expect(time({ days: ["thu"], from: "01:00", to: "02:00" }, "2027-03-11T01:30:00+02:00")).toBe(
      false,
    );
  });

  it("time: a window across midnight belongs to the day it starts on", () => {
    const time = (iso: string) =>
      allows(
        { time_utc: { days: ["fri"], from: "22:00", to: "02:00" } },
        input({ now: new Date(iso) }),
      );
    expect(time("2027-03-12T21:59:59Z")).toBe(false); // Friday, before
    expect(time("2027-03-12T22:00:00Z")).toBe(true); // Friday, start
    expect(time("2027-03-12T23:59:59Z")).toBe(true);
    expect(time("2027-03-13T00:00:00Z")).toBe(true); // Saturday, still Friday's window
    expect(time("2027-03-13T01:59:59Z")).toBe(true);
    expect(time("2027-03-13T02:00:00Z")).toBe(false); // `to` is exclusive
    expect(time("2027-03-13T22:30:00Z")).toBe(false); // Saturday evening: not listed
    expect(time("2027-03-12T01:00:00Z")).toBe(false); // Friday 01:00 is Thursday's window
    // Sunday into Monday: the week wraps too.
    const sun = { time_utc: { days: ["sun"], from: "23:00", to: "01:00" } };
    expect(allows(sun, input({ now: new Date("2027-03-15T00:30:00Z") }))).toBe(true);
    expect(allows(sun, input({ now: new Date("2027-03-14T00:30:00Z") }))).toBe(false);
  });

  it("conditions of one rule are ANDed", () => {
    const when = {
      action_type: ["http.*"],
      estimated_cost: { currency: "USD", lte_micros: "500000" },
      target: { hosts: ["api.example.com"] },
      time_utc: { days: ["wed"], from: "08:00", to: "18:00" },
    };
    expect(one("ALLOW", when, input())).toBe("ALLOW");
    expect(one("ALLOW", when, input({ action_type: "cms.publish" }))).toBe("default");
    expect(one("ALLOW", when, input({ estimate: usd("500001") }))).toBe("default");
    expect(one("ALLOW", when, input({ target: at("https://other.example.com/") }))).toBe("default");
    expect(one("ALLOW", when, input({ now: new Date("2027-03-10T18:00:00Z") }))).toBe("default");
    // A DENY rule with a condition that plainly does not match does not match either.
    expect(one("DENY", when, input({ estimate: usd("500001") }))).toBe("default");
  });

  it("the most restrictive matching rule wins in every order; all matches are cited in document order", () => {
    const rules: Rule[] = [
      { id: "allow", effect: "ALLOW", when: HTTP },
      { id: "ask", effect: "REQUIRE_APPROVAL", when: HTTP },
      { id: "deny", effect: "DENY", when: HTTP },
    ];
    const pick = (ids: string[]) => ids.map((id) => rules.find((r) => r.id === id) as Rule);
    const perms = [
      ["allow", "ask", "deny"],
      ["allow", "deny", "ask"],
      ["ask", "allow", "deny"],
      ["ask", "deny", "allow"],
      ["deny", "allow", "ask"],
      ["deny", "ask", "allow"],
    ];
    for (const p of perms)
      expect(evaluatePolicy(doc(pick(p)), input())).toEqual({
        decision: "DENY",
        reason: "rule",
        matched_rules: p,
      });
    for (const p of [
      ["allow", "ask"],
      ["ask", "allow"],
    ])
      expect(evaluatePolicy(doc(pick(p)), input())).toEqual({
        decision: "REQUIRE_APPROVAL",
        reason: "rule",
        matched_rules: p,
      });
    for (const p of [
      ["allow", "deny"],
      ["deny", "allow"],
      ["ask", "deny"],
      ["deny", "ask"],
    ])
      expect(evaluatePolicy(doc(pick(p)), input()).decision).toBe("DENY");
    expect(evaluatePolicy(doc(pick(["allow"]), "DENY"), input())).toEqual({
      decision: "ALLOW",
      reason: "rule",
      matched_rules: ["allow"],
    });
    // A rule that does not match is not cited.
    const mixed: Rule[] = [
      { id: "cms", effect: "DENY", when: { action_type: ["cms.*"] } },
      ...pick(["allow"]),
    ];
    expect(evaluatePolicy(doc(mixed), input())).toEqual({
      decision: "ALLOW",
      reason: "rule",
      matched_rules: ["allow"],
    });
  });

  it("a condition that cannot be evaluated is read against the caller", () => {
    const cost = { estimated_cost: { currency: "USD", lte_micros: "500000" } };
    const hosts = { target: { hosts: ["api.example.com"] } };
    const prefix = { target: { url_prefixes: ["https://api.example.com/v1"] } };
    const cases: [string, Record<string, unknown>, PolicyInput][] = [
      ["no estimate", cost, input({ estimate: { state: "not_applicable", note: "free" } })],
      [
        "another currency",
        cost,
        input({
          estimate: { state: "known", amount_micros: "1", currency: "EUR", basis: "server_cap" },
        }),
      ],
      ["no target (hosts)", hosts, input({ target: null })],
      ["no target (prefixes)", prefix, input({ target: null })],
      ["unparseable URL", prefix, input({ target: { host: "api.example.com", url: "not a url" } })],
      [
        "URL with user info",
        prefix,
        input({
          target: { host: "api.example.com", url: "https://api.example.com@evil.test/v1" },
        }),
      ],
      [
        "user info and a matching host entry",
        hosts,
        input({
          target: { host: "api.example.com", url: "https://user:pw@api.example.com/v1" },
        }),
      ],
      [
        "another scheme",
        prefix,
        input({ target: { host: "api.example.com", url: "ftp://api.example.com/v1" } }),
      ],
      ...[
        "https://api.example.com/v1/%2e%2e/admin",
        "https://api.example.com/v1/a%2Fb",
        "https://api.example.com/v1/a%5cb",
        "https://api.example.com/v1\\admin",
        "https://api.example.com/v1//admin",
        "https://api.example.com/v1/x%2Ey",
      ].map((url): [string, Record<string, unknown>, PolicyInput] => [
        url,
        prefix,
        input({ target: { host: "api.example.com", url } }),
      ]),
    ];
    for (const [name, when, i] of cases) {
      expect([name, one("ALLOW", { ...HTTP, ...when }, i)]).toEqual([name, "default"]);
      expect([name, one("DENY", when, i)]).toEqual([name, "DENY"]);
      expect([name, one("REQUIRE_APPROVAL", when, i)]).toEqual([name, "REQUIRE_APPROVAL"]);
    }
    // A host entry still decides when only the URL entries cannot be compared.
    const both = {
      target: { hosts: ["api.example.com"], url_prefixes: ["https://api.example.com/v1"] },
    };
    const odd = input({
      target: { host: "api.example.com", url: "https://api.example.com/v1//admin" },
    });
    expect(one("ALLOW", { ...HTTP, ...both }, odd)).toBe("ALLOW");
    // And with a host entry that does not match, the uncomparable URL still counts against.
    const other = {
      target: { hosts: ["other.example.com"], url_prefixes: ["https://api.example.com/v1"] },
    };
    expect(one("ALLOW", { ...HTTP, ...other }, odd)).toBe("default");
    expect(one("DENY", other, odd)).toBe("DENY");
  });

  it("an unreadable policy or input is DENY with reason policy_unreadable, and nothing throws", () => {
    const ok = doc([{ id: "allow", effect: "ALLOW", when: HTTP }]);
    const UNREADABLE = { decision: "DENY", reason: "policy_unreadable", matched_rules: [] };
    const many = Array.from({ length: 101 }, (_, i): Rule => ({
      id: `r${String(i)}`,
      effect: "DENY",
    }));
    const documents: unknown[] = [
      { ...ok, schema: "levyrail.policy.v2" },
      { ...ok, extra: true },
      { ...ok, default: "ALLOW" },
      doc([{ id: "open", effect: "ALLOW" }]),
      doc([{ id: "open", effect: "ALLOW", when: { target: { hosts: ["a.example.org"] } } }]),
      doc([{ id: "x", effect: "ALLOW", when: { ...HTTP, unknown_condition: 1 } }]),
      doc([
        { id: "same", effect: "DENY" },
        { id: "same", effect: "DENY" },
      ]),
      doc(many),
      "levyrail.policy.v1",
      [],
      undefined,
      42,
      {},
    ];
    for (const d of documents) expect(evaluatePolicy(d, input())).toEqual(UNREADABLE);
    const inputs: unknown[] = [
      input({ now: new Date("nonsense") }),
      { ...input(), now: "2027-03-10T12:00:00Z" },
      input({ action_type: "HTTP.request" }),
      input({ action_type: "http" }),
      { ...input(), action_type: undefined },
      { ...input(), estimate: undefined },
      {
        ...input(),
        estimate: { state: "known", amount_micros: 5, currency: "USD", basis: "server_cap" },
      },
      {
        ...input(),
        estimate: { state: "known", amount_micros: "-1", currency: "USD", basis: "server_cap" },
      },
      { ...input(), target: { host: 7, url: 7 } },
      { ...input(), target: "https://api.example.com/" },
      null,
      undefined,
    ];
    for (const i of inputs) expect(evaluatePolicy(ok, i as PolicyInput)).toEqual(UNREADABLE);
    // The same document with a usable input does decide.
    expect(evaluatePolicy(ok, input()).decision).toBe("ALLOW");
  });

  it("shuffling the rules never changes the decision or the set of cited rules", () => {
    let seed = 20_261_130;
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const effects: Effect[] = ["ALLOW", "DENY", "REQUIRE_APPROVAL"];
    const whens: Record<string, unknown>[] = [
      { action_type: ["http.*"] },
      { action_type: ["cms.*"] },
      { action_type: ["http.request"], estimated_cost: { currency: "USD", lte_micros: "100" } },
      { action_type: ["http.request"], estimated_cost: { currency: "EUR", lte_micros: "100" } },
      { action_type: ["http.request"], target: { hosts: ["*.example.com"] } },
      { action_type: ["http.request"], target: { url_prefixes: ["https://api.example.com/v2"] } },
      { action_type: ["http.*"], time_utc: { days: ["wed"], from: "10:00", to: "14:00" } },
    ];
    const inputs = [
      input(),
      input({ estimate: usd("50") }),
      input({ target: null }),
      input({ action_type: "cms.publish", now: new Date("2027-03-13T03:00:00Z") }),
    ];
    for (let round = 0; round < 200; round++) {
      const rules = Array.from({ length: 1 + rnd(6) }, (_, i): Rule => ({
        id: `r${String(i)}`,
        effect: effects[rnd(3)] as Effect,
        when: whens[rnd(whens.length)] as Record<string, unknown>,
      }));
      const shuffled = [...rules];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = rnd(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j] as Rule, shuffled[i] as Rule];
      }
      for (const i of inputs) {
        const a = evaluatePolicy(doc(rules), i);
        const b = evaluatePolicy(doc(shuffled), i);
        expect([b.decision, b.reason, [...b.matched_rules].sort()]).toEqual([
          a.decision,
          a.reason,
          [...a.matched_rules].sort(),
        ]);
      }
    }
  });
});

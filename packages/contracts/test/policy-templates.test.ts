// ADR-026 §3.1 (AC-C1 to AC-C6): the catalog of policy templates. Every negative case changes one
// value of a valid set of parameters, so it can only fail for the reason its name gives.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  POLICY_TEMPLATES,
  PolicyDocument,
  describePolicy,
  hostReadAsWritten,
  renderPolicyTemplate,
  type PolicyTemplateResult,
} from "../src/api/index.js";
import { jcsSha256 } from "../src/jcs.js";

const HOSTS = ["api.example.com"];
const CAP = { currency: "USD", lte_micros: "500000" };
/** A valid set of parameters for each template. */
const VALID: Record<string, Record<string, unknown>> = {
  "ask-first.v1": {},
  "wordpress-ask-first.v1": { hosts: HOSTS },
  "own-api-calls.v1": { hosts: HOSTS, cost_cap: CAP },
};
const withHosts = POLICY_TEMPLATES.filter((t) => t.params.includes("hosts"));
const withCap = POLICY_TEMPLATES.filter((t) => t.params.includes("cost_cap"));

const render = (id: string, over: Record<string, unknown>): PolicyTemplateResult =>
  renderPolicyTemplate(id, { ...VALID[id], ...over });
const errors = (r: PolicyTemplateResult) => (r.ok ? [] : r.errors);
const range = (n: number) => Array.from({ length: n }, (_, i) => `h${String(i)}.example.com`);

describe("AC-C1: bounds, refused and never clamped", () => {
  it("every template renders its valid parameters to a document that passes PolicyDocument", () => {
    expect(POLICY_TEMPLATES.map((t) => t.id)).toEqual(Object.keys(VALID));
    for (const t of POLICY_TEMPLATES) {
      const r = render(t.id, {});
      expect(r.ok, t.id).toBe(true);
      if (r.ok) expect(PolicyDocument.safeParse(r.document).success, t.id).toBe(true);
    }
  });

  it("hosts: 1 and 20 entries pass, in the order typed; 0 and 21 are out of bounds", () => {
    for (const t of withHosts) {
      for (const n of [1, 20]) {
        const r = render(t.id, { hosts: range(n) });
        expect(r.ok, `${t.id} ${String(n)}`).toBe(true);
        if (r.ok) expect(r.document.rules[0]?.when?.target?.hosts).toEqual(range(n));
      }
      for (const n of [0, 21])
        expect(errors(render(t.id, { hosts: range(n) })), `${t.id} ${String(n)}`).toEqual([
          { param: "hosts", reason: "out_of_bounds" },
        ]);
      for (const bad of ["a.example.com", null, 1, { 0: "a.example.com" }])
        expect(errors(render(t.id, { hosts: bad })), JSON.stringify(bad)).toEqual([
          { param: "hosts", reason: "out_of_bounds" },
        ]);
    }
  });

  it("hosts: the bound comes before any copy: a huge sparse array is out of bounds at once (Codex S1 on #1536)", () => {
    for (const t of withHosts)
      expect(errors(render(t.id, { hosts: new Array(2 ** 32 - 1) })), t.id).toEqual([
        { param: "hosts", reason: "out_of_bounds" },
      ]);
    // a sparse array within the bound is still read hole by hole: a hole is an invalid host
    const holed = new Array<unknown>(2);
    holed[1] = "ok.example.com";
    expect(errors(render("wordpress-ask-first.v1", { hosts: holed }))).toEqual([
      { param: "hosts", reason: "invalid_host", index: 0 },
    ]);
  }, 5000);

  it("hosts: what is copied is what was bounded: an own iterator or a growing array adds nothing (review of the fix)", () => {
    const many = Array.from({ length: 100 }, (_, i) => `h${String(i)}.example.com`);
    const hostsOf = (r: ReturnType<typeof render>) =>
      r.ok ? r.document.rules[0]?.when?.target?.hosts : r.errors;
    // an own iterator that yields more than the array holds
    const iterating = ["a.example.com"];
    (iterating as unknown as Record<symbol, unknown>)[Symbol.iterator] = function* () {
      yield* many;
    };
    expect(hostsOf(render("wordpress-ask-first.v1", { hosts: iterating }))).toEqual([
      "a.example.com",
    ]);
    // an index getter that grows the array while it is read
    const growing = ["a.example.com", "b.example.com"];
    Object.defineProperty(growing, 0, {
      get() {
        if (growing.length < 50) for (const h of many) growing.push(h);
        return "a.example.com";
      },
    });
    expect(hostsOf(render("wordpress-ask-first.v1", { hosts: growing }))).toEqual([
      "a.example.com",
      "b.example.com",
    ]);
  });

  it("hosts: a repeat is a duplicate, at the index of the repeat", () => {
    for (const t of withHosts)
      expect(
        errors(render(t.id, { hosts: ["a.example.com", "b.example.com", "a.example.com"] })),
      ).toEqual([{ param: "hosts", reason: "duplicate", index: 2 }]);
  });

  it("hosts: a pattern, a URL, a port, upper case, an empty string and every ADR-025 §2.2 form are invalid", () => {
    const bad = [
      "*.example.com",
      "Example.com",
      "https://api.example.com",
      "api.example.com:8443",
      "",
      "2130706433",
      "127.1",
      "0x7f.0.0.1",
      "xn--a.example.com",
      "a.b.123",
      "bücher.example",
      "1.2.3.4",
      "a..example.com",
      "-a.example.com",
      "a.example.com.",
      "a.0xg",
      7,
    ];
    for (const t of withHosts)
      for (const h of bad)
        expect(
          errors(render(t.id, { hosts: ["ok.example.com", h] })),
          `${t.id} ${String(h)}`,
        ).toEqual([{ param: "hosts", reason: "invalid_host", index: 1 }]);
  });

  it("hosts: the refusal of a parser-dependent host is the one describePolicy reads (one source)", () => {
    for (const h of ["xn--a.example.com", "a.xn--b.example.com", "127.1", "0x7f.0.0.1"]) {
      expect(hostReadAsWritten(h), h).toBe(false);
      expect(render("wordpress-ask-first.v1", { hosts: [h] }).ok, h).toBe(false);
    }
    for (const h of ["blog.example.com", "localhost", "a-b.example.co.uk"]) {
      expect(hostReadAsWritten(h), h).toBe(true);
      expect(render("wordpress-ask-first.v1", { hosts: [h] }).ok, h).toBe(true);
    }
  });

  it("hosts: hostReadAsWritten is true exactly when describePolicy adds no caveat to the host", () => {
    // AC-C1, one source: the catalog's refusal and describePolicy's caveat cannot drift apart
    const base = JSON.stringify(
      (
        renderPolicyTemplate("wordpress-ask-first.v1", { hosts: ["h.example.com"] }) as {
          document: unknown;
        }
      ).document,
    );
    for (const h of [
      "blog.example.com",
      "localhost",
      "a--b.example.com",
      "xn--a.example.com",
      "ab--c.example.com",
      "127.1",
      "0x7f.0.0.1",
      "1.2.3.4",
      "a.example.0",
      "Blog.example.com",
    ]) {
      const doc = PolicyDocument.safeParse(JSON.parse(base.replaceAll("h.example.com", h)));
      if (!doc.success) continue;
      const line = JSON.stringify(describePolicy(doc.data));
      const caveat = /no target can match|may not be read as written/.test(line);
      expect(caveat, h).toBe(!hostReadAsWritten(h));
    }
  });

  it("hosts: a label of 63 characters and a host of 253 pass; 64 and 254 are invalid", () => {
    const label = (n: number) => "a".repeat(n);
    expect(render("wordpress-ask-first.v1", { hosts: [`${label(63)}.example.com`] }).ok).toBe(true);
    expect(
      errors(render("wordpress-ask-first.v1", { hosts: [`${label(64)}.example.com`] })),
    ).toEqual([{ param: "hosts", reason: "invalid_host", index: 0 }]);
    const long = (n: number) => `${[label(63), label(63), label(63)].join(".")}.${label(n)}`;
    expect(long(61).length).toBe(253);
    expect(render("wordpress-ask-first.v1", { hosts: [long(61)] }).ok).toBe(true);
    expect(errors(render("wordpress-ask-first.v1", { hosts: [long(62)] }))).toEqual([
      { param: "hosts", reason: "invalid_host", index: 0 },
    ]);
    expect(render("wordpress-ask-first.v1", { hosts: ["a--b.example.com"] }).ok).toBe(true);
    expect(render("wordpress-ask-first.v1", { hosts: ["ab--c.example.com"] }).ok).toBe(false);
    // a sparse array has a hole, which is not a host
    const sparse: string[] = ["a.example.com"];
    sparse[2] = "b.example.com";
    expect(render("wordpress-ask-first.v1", { hosts: sparse }).ok).toBe(false);
  });

  it('cost_cap: "1" and "5000000" pass; every other amount and currency is out of bounds', () => {
    for (const t of withCap) {
      for (const m of ["1", "5000000"])
        expect(render(t.id, { cost_cap: { ...CAP, lte_micros: m } }).ok, m).toBe(true);
      for (const m of [
        "0",
        "5000001",
        "05",
        "1e6",
        " 1",
        "1 ",
        "-1",
        "1.5",
        "",
        1,
        5_000_000n,
        null,
      ])
        expect(errors(render(t.id, { cost_cap: { ...CAP, lte_micros: m } })), String(m)).toEqual([
          { param: "cost_cap", reason: "out_of_bounds" },
        ]);
      for (const c of ["usd", "US", "USDT", "", 840, null])
        expect(errors(render(t.id, { cost_cap: { ...CAP, currency: c } })), String(c)).toEqual([
          { param: "cost_cap", reason: "out_of_bounds" },
        ]);
      for (const bad of ["500000", null, [], 1])
        expect(errors(render(t.id, { cost_cap: bad })), JSON.stringify(bad)).toEqual([
          { param: "cost_cap", reason: "out_of_bounds" },
        ]);
      expect(errors(render(t.id, { cost_cap: { currency: "USD" } }))).toEqual([
        { param: "cost_cap", reason: "missing" },
      ]);
      expect(errors(render(t.id, { cost_cap: { ...CAP, gte_micros: "1" } }))).toEqual([
        { param: "cost_cap.gte_micros", reason: "unknown_key" },
      ]);
    }
  });

  it("the document holds the cap and the currency exactly as typed", () => {
    const r = render("own-api-calls.v1", { cost_cap: { currency: "JPY", lte_micros: "5000000" } });
    expect(r.ok && r.document.rules[0]?.when?.estimated_cost).toEqual({
      currency: "JPY",
      lte_micros: "5000000",
    });
  });

  it("a missing parameter is missing; an extra key is unknown_key, also for ask-first.v1", () => {
    for (const t of POLICY_TEMPLATES) {
      for (const p of t.params)
        expect(
          errors(renderPolicyTemplate(t.id, { ...VALID[t.id], [p]: undefined })),
          `${t.id} ${p}`,
        ).toEqual([{ param: p, reason: "missing" }]);
      expect(errors(render(t.id, { extra: 1 })), t.id).toEqual([
        { param: "extra", reason: "unknown_key" },
      ]);
    }
    expect(errors(render("ask-first.v1", { hosts: HOSTS }))).toEqual([
      { param: "hosts", reason: "unknown_key" },
    ]);
    expect(renderPolicyTemplate("ask-first.v1", undefined).ok).toBe(true);
    expect(errors(renderPolicyTemplate("own-api-calls.v1", null))).toEqual([
      { param: "params", reason: "out_of_bounds" },
      { param: "hosts", reason: "missing" },
      { param: "cost_cap", reason: "missing" },
    ]);
    // a refusal always names something, also for a template with no parameter (ADR-026 §2.1)
    for (const bad of [null, [], "x", 1, new Date(0)])
      expect(errors(renderPolicyTemplate("ask-first.v1", bad)), String(bad)).toEqual([
        { param: "params", reason: "out_of_bounds" },
      ]);
    // a key inside cost_cap is named as such, so the form can put it on the cost field
    expect(errors(render("own-api-calls.v1", { cost_cap: { ...CAP, hosts: 1 } }))).toEqual([
      { param: "cost_cap.hosts", reason: "unknown_key" },
    ]);
  });

  it("collects every error of one render, so the form can show them all", () => {
    expect(
      errors(
        renderPolicyTemplate("own-api-calls.v1", {
          hosts: ["a.example.com", "A.example.com", "a.example.com"],
          cost_cap: { currency: "usd", lte_micros: "1" },
          other: true,
        }),
      ),
    ).toEqual([
      { param: "other", reason: "unknown_key" },
      { param: "hosts", reason: "invalid_host", index: 1 },
      { param: "hosts", reason: "duplicate", index: 2 },
      { param: "cost_cap", reason: "out_of_bounds" },
    ]);
  });
});

describe("AC-C1: the documents of §2.3, exactly", () => {
  it("renders each template to the document the ADR and spec §4.5b state", () => {
    const H = ["b.example.com", "a.example.com"];
    expect(renderPolicyTemplate("ask-first.v1", {})).toEqual({
      ok: true,
      document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
    });
    expect(renderPolicyTemplate("wordpress-ask-first.v1", { hosts: H })).toEqual({
      ok: true,
      document: {
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          {
            id: "tpl-wp-ask",
            effect: "REQUIRE_APPROVAL",
            when: { action_type: ["cms.*"], target: { hosts: H } },
          },
        ],
      },
    });
    expect(renderPolicyTemplate("own-api-calls.v1", { hosts: H, cost_cap: CAP })).toEqual({
      ok: true,
      document: {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [
          {
            id: "tpl-api-allow",
            effect: "ALLOW",
            when: {
              action_type: ["http.request"],
              target: { hosts: H },
              estimated_cost: { currency: "USD", lte_micros: "500000" },
            },
          },
        ],
      },
    });
  });

  it("allows a label that starts with 0x when it is not the last one", () => {
    expect(render("wordpress-ask-first.v1", { hosts: ["0xab.example.com"] }).ok).toBe(true);
  });
});

describe("AC-C2: what a template may contain (§2.3), for every template and value", () => {
  const MONEY = /^(x402|payment|payments|refund|refunds|wallet|transfer|payout)\./;
  const samples = [
    ...POLICY_TEMPLATES.map((t) => render(t.id, {})),
    ...withHosts.map((t) => render(t.id, { hosts: range(20) })),
    ...withCap.map((t) => render(t.id, { cost_cap: { currency: "EUR", lte_micros: "1" } })),
  ];

  it("never defaults to ALLOW; every ALLOW rule has one exact type and a hosts target", () => {
    expect(samples.length).toBeGreaterThan(5);
    for (const r of samples) {
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.document.default).not.toBe("ALLOW");
      for (const rule of r.document.rules) {
        expect(rule.id.startsWith("tpl-"), rule.id).toBe(true);
        if (rule.effect !== "ALLOW") continue;
        const types = rule.when?.action_type ?? [];
        expect(types).toHaveLength(1);
        expect(types[0]?.endsWith(".*"), types[0]).toBe(false);
        expect(types[0]?.startsWith("cms."), types[0]).toBe(false);
        expect(MONEY.test(types[0] ?? ""), types[0]).toBe(false);
        expect(rule.when?.target?.hosts?.length ?? 0).toBeGreaterThan(0);
        expect(rule.when?.target?.url_prefixes).toBeUndefined();
        expect(rule.when?.target?.hosts?.some((h) => h.startsWith("*."))).toBe(false);
      }
    }
  });
});

describe("AC-C3: determinism", () => {
  const SCRIPT = `
    import { renderPolicyTemplate } from "./src/api/index.ts";
    import { jcsSha256 } from "./src/jcs.ts";
    const r = renderPolicyTemplate("own-api-calls.v1", { hosts: ["b.example.com", "a.example.com"], cost_cap: { currency: "USD", lte_micros: "250000" } });
    process.stdout.write(r.ok ? jcsSha256(r.document) : "error");
  `;

  it("the same parameters give the same document and document_hash, in this and another process", () => {
    const params = {
      hosts: ["b.example.com", "a.example.com"],
      cost_cap: { currency: "USD", lte_micros: "250000" },
    };
    const a = renderPolicyTemplate("own-api-calls.v1", params);
    const b = renderPolicyTemplate("own-api-calls.v1", structuredClone(params));
    expect(a).toEqual(b);
    const hash = a.ok ? jcsSha256(a.document) : "";
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const other = execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", SCRIPT],
      {
        cwd: new URL("..", import.meta.url),
        encoding: "utf8",
      },
    );
    expect(other).toBe(hash);
  });

  it("the document does not share arrays with the caller's parameters", () => {
    const hosts = ["a.example.com"];
    const r = renderPolicyTemplate("wordpress-ask-first.v1", { hosts });
    hosts.push("evil.example.com");
    expect(r.ok && r.document.rules[0]?.when?.target?.hosts).toEqual(["a.example.com"]);
  });
});

describe("AC-C4: titles and error text", () => {
  const CLAIM = /safe|secure|compliant|recommended|best practice/i;

  it("no title makes a claim or is longer than 60 characters", () => {
    for (const t of POLICY_TEMPLATES) {
      expect(CLAIM.test(t.title), t.title).toBe(false);
      expect(t.title.length, t.title).toBeLessThanOrEqual(60);
    }
  });

  it("no error a render can give holds such a word", () => {
    const all = [
      renderPolicyTemplate("nope.v1", {}),
      render("own-api-calls.v1", { hosts: [], cost_cap: 1, x: 1 }),
      render("wordpress-ask-first.v1", { hosts: ["A", "A"] }),
    ];
    for (const r of all) expect(CLAIM.test(JSON.stringify(r))).toBe(false);
  });
});

describe("AC-C5: the id", () => {
  it("an unknown id or one that breaks the pattern is an error, never a default template", () => {
    for (const id of [
      "nope.v1",
      "ask-first",
      "ask-first.v0",
      "ask-first.v2",
      "Ask-first.v1",
      " ask-first.v1",
      "ask-first.v1 ",
      "",
      null,
      undefined,
      1,
      { id: "ask-first.v1" },
    ])
      expect(
        renderPolicyTemplate(id, {}),
        typeof id === "object" ? JSON.stringify(id) : String(id),
      ).toEqual({
        ok: false,
        errors: [{ param: "id", reason: "unknown_key" }],
      });
  });

  it("every id matches the pattern and appears once", () => {
    const ids = POLICY_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]{1,48}\.v[1-9][0-9]*$/);
  });
});

describe("AC-C6: versions", () => {
  it("the chooser's list (current only) holds each template name once", () => {
    const names = POLICY_TEMPLATES.filter((t) => t.current).map((t) => t.id.replace(/\.v\d+$/, ""));
    expect(names).toEqual(["ask-first", "wordpress-ask-first", "own-api-calls"]);
  });

  // "a superseded id still renders" gets its test with the first `current: false` template: no v1
  // template is superseded, and a copy with `current: false` would only compare a closure with itself

  it("the catalog and its templates are frozen", () => {
    expect(Object.isFrozen(POLICY_TEMPLATES)).toBe(true);
    for (const t of POLICY_TEMPLATES) {
      expect(Object.isFrozen(t)).toBe(true);
      expect(Object.isFrozen(t.params)).toBe(true);
    }
  });
});

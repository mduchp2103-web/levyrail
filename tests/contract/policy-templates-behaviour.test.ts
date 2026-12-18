// ADR-026 §3.2: what each template decides, through the real evaluator (`evaluatePolicy`, ADR-008
// §2.2, docs/lev-012/spec-policy-evaluator.md). Each row is one action against the rendered
// document. The last two rows of `own-api-calls.v1` pin the facts of §2.3 (any method, any port,
// both schemes): they fail if an evaluator change makes the template narrower or wider without a
// new template version.
import { evaluatePolicy, type Estimate, type PolicyInput } from "@levyrail/actions-core";
import { renderPolicyTemplate } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";

const NOW = new Date("2026-12-17T10:00:00Z");
const usd = (amount: string, currency = "USD"): Estimate => ({
  state: "known",
  amount_micros: amount,
  currency,
  basis: "customer_estimate",
});
const NA: Estimate = { state: "not_applicable", note: "no cost" };

const at = (url: string) => ({ host: new URL(url).host, url });
const action = (
  action_type: string,
  url: string | null,
  estimate: Estimate = usd("1"),
): PolicyInput => ({ action_type, target: url === null ? null : at(url), estimate, now: NOW });

const documentOf = (id: string, params: unknown): unknown => {
  const r = renderPolicyTemplate(id, params);
  if (!r.ok) throw new Error(`${id}: ${JSON.stringify(r.errors)}`);
  return r.document;
};

type Row = readonly [string, PolicyInput, "ALLOW" | "REQUIRE_APPROVAL" | "DENY", readonly string[]];

const check = (document: unknown, rows: readonly Row[]) => {
  for (const [name, input, decision, matched] of rows) {
    const r = evaluatePolicy(document, input);
    expect({ decision: r.decision, matched: r.matched_rules }, name).toEqual({ decision, matched });
    expect(r.reason, name).toBe(matched.length > 0 ? "rule" : "default");
  }
};

describe("ask-first.v1", () => {
  it("sends every action to a person, by the default", () => {
    check(documentOf("ask-first.v1", {}), [
      ["http.request", action("http.request", "https://api.example.com/x"), "REQUIRE_APPROVAL", []],
      [
        "cms.publish_post",
        action("cms.publish_post", "https://blog.example.com/"),
        "REQUIRE_APPROVAL",
        [],
      ],
      ["x402.payment", action("x402.payment", "https://pay.example.com/"), "REQUIRE_APPROVAL", []],
      ["no target", action("custom.thing", null, NA), "REQUIRE_APPROVAL", []],
      [
        "a large estimate",
        action("http.request", "http://a.example.org:81/", usd("999999999")),
        "REQUIRE_APPROVAL",
        [],
      ],
    ]);
  });
});

describe("wordpress-ask-first.v1 with H = [blog.example.com]", () => {
  const doc = documentOf("wordpress-ask-first.v1", { hosts: ["blog.example.com"] });

  it("asks for a cms action on the host or with no target, and denies everything else", () => {
    check(doc, [
      [
        "on the host",
        action("cms.publish_post", "https://blog.example.com/p"),
        "REQUIRE_APPROVAL",
        ["tpl-wp-ask"],
      ],
      ["another host", action("cms.publish_post", "https://other.example.com/p"), "DENY", []],
      ["a subdomain", action("cms.publish_post", "https://x.blog.example.com/p"), "DENY", []],
      [
        "a suffix trick",
        action("cms.publish_post", "https://blog.example.com.evil.net/p"),
        "DENY",
        [],
      ],
      ["no target", action("cms.publish_post", null), "REQUIRE_APPROVAL", ["tpl-wp-ask"]],
      ["http.request on the host", action("http.request", "https://blog.example.com/"), "DENY", []],
      ["x402.payment", action("x402.payment", "https://blog.example.com/"), "DENY", []],
    ]);
  });
});

describe("own-api-calls.v1 with H = [api.example.com], C = USD 500000", () => {
  const doc = documentOf("own-api-calls.v1", {
    hosts: ["api.example.com"],
    cost_cap: { currency: "USD", lte_micros: "500000" },
  });
  const API = "https://api.example.com/x";

  it("allows a declared estimate up to the cap, inclusive, in its currency only", () => {
    check(doc, [
      ["250000 USD", action("http.request", API, usd("250000")), "ALLOW", ["tpl-api-allow"]],
      [
        "500000 USD, the cap",
        action("http.request", API, usd("500000")),
        "ALLOW",
        ["tpl-api-allow"],
      ],
      ["500001 USD", action("http.request", API, usd("500001")), "REQUIRE_APPROVAL", []],
      ["250000 EUR", action("http.request", API, usd("250000", "EUR")), "REQUIRE_APPROVAL", []],
      ["not applicable", action("http.request", API, NA), "REQUIRE_APPROVAL", []],
    ]);
  });

  it("allows up to the highest cap a template takes, and a second host as the first", () => {
    const top = documentOf("own-api-calls.v1", {
      hosts: ["api.example.com", "api2.example.com"],
      cost_cap: { currency: "USD", lte_micros: "5000000" },
    });
    check(top, [
      ["5000000 USD", action("http.request", API, usd("5000000")), "ALLOW", ["tpl-api-allow"]],
      ["5000001 USD", action("http.request", API, usd("5000001")), "REQUIRE_APPROVAL", []],
      [
        "the second host",
        action("http.request", "https://api2.example.com/x", usd("1")),
        "ALLOW",
        ["tpl-api-allow"],
      ],
      [
        "a third host",
        action("http.request", "https://api3.example.com/x"),
        "REQUIRE_APPROVAL",
        [],
      ],
    ]);
  });

  it("asks for another host, a subdomain, a suffix trick, no target, another type", () => {
    check(doc, [
      [
        "another host",
        action("http.request", "https://other.example.com/x"),
        "REQUIRE_APPROVAL",
        [],
      ],
      [
        "a subdomain",
        action("http.request", "https://sub.api.example.com/x"),
        "REQUIRE_APPROVAL",
        [],
      ],
      [
        "a suffix trick",
        action("http.request", "https://api.example.com.evil.net/x"),
        "REQUIRE_APPROVAL",
        [],
      ],
      ["no target", action("http.request", null), "REQUIRE_APPROVAL", []],
      ["cms.publish_post", action("cms.publish_post", API), "REQUIRE_APPROVAL", []],
      ["x402.payment", action("x402.payment", API), "REQUIRE_APPROVAL", []],
    ]);
  });

  it("allows any method, any port and both schemes on the host (§2.3, the facts the screen states)", () => {
    // the policy input holds no method: a DELETE is the same input as a GET
    check(doc, [
      [
        "DELETE https",
        action("http.request", "https://api.example.com/x"),
        "ALLOW",
        ["tpl-api-allow"],
      ],
      [
        "http on 8080",
        action("http.request", "http://api.example.com:8080/x"),
        "ALLOW",
        ["tpl-api-allow"],
      ],
    ]);
  });
});

describe("no template allows a cms or money-moving type, by behaviour", () => {
  it("never yields ALLOW for cms.*, x402.* or a payment, whatever the host and estimate", () => {
    const docs = [
      documentOf("ask-first.v1", {}),
      documentOf("wordpress-ask-first.v1", { hosts: ["api.example.com"] }),
      documentOf("own-api-calls.v1", {
        hosts: ["api.example.com"],
        cost_cap: { currency: "USD", lte_micros: "5000000" },
      }),
    ];
    const types = [
      "cms.publish_post",
      "cms.update_post",
      "x402.payment",
      "payment.send",
      "refund.issue",
    ];
    for (const doc of docs)
      for (const type of types)
        for (const url of ["https://api.example.com/x", null])
          expect(
            evaluatePolicy(doc, action(type, url, usd("1"))).decision,
            `${type} ${String(url)}`,
          ).not.toBe("ALLOW");
  });
});

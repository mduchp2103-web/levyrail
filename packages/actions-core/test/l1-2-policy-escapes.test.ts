// L1-2 (round 7 audit, low): a URL prefix cannot be compared with a path whose escapes are not
// valid text. Overlong UTF-8 (`%c0%ae` is `.` to a broken decoder), other bytes that are not
// UTF-8, and control characters (`%00` to `%1f`, `%7f`) leave the prefix entries "cannot
// evaluate", so an ALLOW rule never lets such a target through without a person
// (docs/lev-012/spec-policy-evaluator.md). Pure: no database and no tenant at this level.
import { describe, expect, it } from "vitest";
import { type PolicyInput, evaluatePolicy } from "../src/index.js";

type Effect = "ALLOW" | "DENY" | "REQUIRE_APPROVAL";
const NOON = new Date("2027-03-10T12:00:30Z");
const at = (url: string): PolicyInput => ({
  action_type: "http.request",
  estimate: { state: "known", amount_micros: "1", currency: "USD", basis: "customer_estimate" },
  target: { host: new URL(url).host, url },
  now: NOON,
});
const one = (effect: Effect, when: Record<string, unknown>, i: PolicyInput) => {
  const r = evaluatePolicy(
    {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [{ id: "r", effect, when }],
    },
    i,
  );
  return r.reason === "rule" ? r.decision : r.reason;
};
const HTTP = { action_type: ["http.request"] };
const prefix = (p: string) => ({ target: { url_prefixes: [p] } });

describe("L1-2: escapes that are not valid text", () => {
  const PUBLIC = "https://site.example/public/";
  it("overlong, non-UTF-8 and control escapes cannot be compared with a prefix", () => {
    for (const path of [
      "/public/%c0%ae%c0%ae/admin",
      "/public/..%c0%afadmin",
      "/public/.%00./admin",
      "/public/%C0%AE%C0%AE/admin",
      "/public/a%ff",
      "/public/a%e9",
      "/public/a%c3",
      "/public/a%ed%a0%80",
      "/public/a%1f",
      "/public/a%0A",
      "/public/a%7f",
      "/public/a%f4%90%80%80", // above U+10FFFF
      "/public/a\u0001b", // raw: escaped only by the URL parser
      "/public/a\u007fb",
    ]) {
      const i = at(`https://site.example${path}`);
      expect([path, one("ALLOW", { ...HTTP, ...prefix(PUBLIC) }, i)]).toEqual([path, "default"]);
      expect([path, one("DENY", prefix(PUBLIC), i)]).toEqual([path, "DENY"]);
      expect([path, one("REQUIRE_APPROVAL", prefix(PUBLIC), i)]).toEqual([
        path,
        "REQUIRE_APPROVAL",
      ]);
    }
  });

  it("valid UTF-8 and printable escapes still match", () => {
    for (const path of ["/public/caf%c3%a9", "/public/a%20b", "/public/%F0%9F%98%80", "/public/x"])
      expect([
        path,
        one("ALLOW", { ...HTTP, ...prefix(PUBLIC) }, at(`https://site.example${path}`)),
      ]).toEqual([path, "ALLOW"]);
    // Outside the prefix is still no match, never an ALLOW.
    expect(one("ALLOW", { ...HTTP, ...prefix(PUBLIC) }, at("https://site.example/admin"))).toBe(
      "default",
    );
  });
});

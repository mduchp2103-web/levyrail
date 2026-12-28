// Round 7. (1) A URL prefix on one host says nothing of a target on another host, however odd that
// target's path is: a DENY for one site must not refuse a link of another. (2) A path segment of only
// dots and spaces (`..%20`) is `..` to some servers, so no prefix is compared with it
// (docs/lev-012/spec-policy-evaluator.md). Pure: no database and no tenant at this level.
import { describe, expect, it } from "vitest";
import { type PolicyInput, evaluatePolicy } from "../src/index.js";

const HTTP = { action_type: ["http.request"] };
const at = (url: string): PolicyInput => ({
  action_type: "http.request",
  estimate: { state: "known", amount_micros: "1", currency: "USD", basis: "customer_estimate" },
  target: { host: new URL(url).host, url },
  now: new Date("2027-03-10T12:00:30Z"),
});
const decide = (rules: object[], url: string) =>
  evaluatePolicy({ schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules }, at(url));
const DENY = {
  id: "deny",
  effect: "DENY",
  when: { target: { url_prefixes: ["https://bank.example/admin"] } },
};
const ALLOW = {
  id: "allow",
  effect: "ALLOW",
  when: { ...HTTP, target: { hosts: ["shop.example", "bank.example"] } },
};

describe("a URL prefix and a path that cannot be compared", () => {
  const odd = ["/a;v=1", "/a%25b", "/a%e9", "/a//b", "/a%0Ab", "/a%2Fb"];

  it("on another host, scheme or port the prefix does not match", () => {
    for (const path of odd)
      for (const origin of ["https://shop.example", "https://bank.example:8443"])
        expect([path, decide([DENY, ALLOW], origin + path)]).toEqual([
          path,
          { decision: "ALLOW", reason: "rule", matched_rules: ["allow"] },
        ]);
  });

  it("on its own host it still refuses, also beside a prefix of another host", () => {
    const two = {
      ...DENY,
      when: { target: { url_prefixes: ["https://shop.example/x", "https://bank.example/admin"] } },
    };
    for (const path of odd)
      for (const rule of [DENY, two])
        for (const origin of ["https://bank.example", "https://bank.example:443"])
          expect([path, decide([rule, ALLOW], origin + path).decision]).toEqual([path, "DENY"]);
  });

  it("a backslash can name another host to another reader, so it is refused as before", () => {
    const url = "https://shop.example\\@bank.example/admin";
    expect(new URL(url).host).toBe("shop.example");
    expect(decide([DENY, ALLOW], url).decision).toBe("DENY");
  });
});

describe("a segment of only dots and spaces", () => {
  const PUBLIC = {
    id: "allow",
    effect: "ALLOW",
    when: { ...HTTP, target: { url_prefixes: ["https://shop.example/public/"] } },
  };
  it("is never let through by an ALLOW", () => {
    for (const p of [
      "..%20/admin",
      "%20../admin",
      ".. /admin",
      "%20/../../x",
      "...%20/a",
      ".%20./a",
    ])
      expect([p, decide([PUBLIC], `https://shop.example/public/${p}`).decision]).toEqual([
        p,
        "REQUIRE_APPROVAL",
      ]);
  });
  it("a space or dots inside a name still match", () => {
    for (const p of ["my%20file.txt", "a..b", "v1.2/x", ".well-known/x", "a.%20b"])
      expect([p, decide([PUBLIC], `https://shop.example/public/${p}`).decision]).toEqual([
        p,
        "ALLOW",
      ]);
  });
});

// R7API-4 (round 7 audit, low): a URL prefix cannot be compared with a path that decodes to a
// character a server may drop or fold: a C1 control (`%c2%85`), a space other than U+0020
// (`%c2%a0`), a line or paragraph separator (`%e2%80%a8`), a format character such as a bidi
// override (`%e2%80%ae`), or text that NFKC changes (fullwidth `/` and `.`: a server that
// normalises serves `/public/．．／admin` as `/admin`). The prefix entries are "cannot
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
const PUBLIC = "https://site.example/public/";
const prefix = { target: { url_prefixes: [PUBLIC] } };

describe("R7API-4: characters a server may drop or fold", () => {
  it("C1 controls, other spaces, separators, format characters and NFKC-changed text cannot be compared with a prefix", () => {
    for (const path of [
      "/public/a%c2%85b", // U+0085 NEXT LINE (C1)
      "/public/a%C2%9Fb", // U+009F (C1)
      "/public/a%c2%a0b", // U+00A0 NO-BREAK SPACE
      "/public/a%e2%80%a8b", // U+2028 LINE SEPARATOR
      "/public/a%e2%80%a9b", // U+2029 PARAGRAPH SEPARATOR
      "/public/a%e2%80%aeb", // U+202E RIGHT-TO-LEFT OVERRIDE
      "/public/a%e2%81%a6b", // U+2066 LEFT-TO-RIGHT ISOLATE
      "/public/a%e2%80%8bb", // U+200B ZERO WIDTH SPACE
      "/public/a%ef%bb%bfb", // U+FEFF
      "/public/%ef%bc%8e%ef%bc%8e%ef%bc%8fadmin", // fullwidth ．．／
      "/public/%ef%bc%8fadmin", // fullwidth ／
      "/public/%e2%80%a4%e2%80%a4/admin", // U+2024 ONE DOT LEADER, NFKC "."
      "/public/a%e1%9a%80b", // U+1680 OGHAM SPACE MARK (NFKC keeps it)
      "/public/.%ef%b8%8f./admin", // U+FE0F VARIATION SELECTOR-16 (default ignorable)
      "/public/.%cd%8f./admin", // U+034F COMBINING GRAPHEME JOINER (default ignorable)
      "/public/a%e1%85%9fb", // U+115F HANGUL CHOSEONG FILLER (default ignorable)
      "/public/..%e2%88%95admin", // U+2215 DIVISION SLASH (a best-fit `/`)
      "/public/..%e2%81%84admin", // U+2044 FRACTION SLASH
      "/public/..%e2%a7%b8admin", // U+29F8 BIG SOLIDUS
      "/public/a\u00a0b", // raw: escaped only by the URL parser
      "/public/\uff0e\uff0e\uff0fadmin",
    ]) {
      const i = at(`https://site.example${path}`);
      expect([path, one("ALLOW", { ...HTTP, ...prefix }, i)]).toEqual([path, "default"]);
      expect([path, one("DENY", prefix, i)]).toEqual([path, "DENY"]);
      expect([path, one("REQUIRE_APPROVAL", prefix, i)]).toEqual([path, "REQUIRE_APPROVAL"]);
    }
  });

  it("text NFKC keeps, and a plain space, still match", () => {
    for (const path of [
      "/public/caf%c3%a9", // é, composed
      "/public/%e6%97%a5%e6%9c%ac", // 日本
      "/public/%F0%9F%98%80",
      "/public/a%20b",
      "/public/x",
    ])
      expect([
        path,
        one("ALLOW", { ...HTTP, ...prefix }, at(`https://site.example${path}`)),
      ]).toEqual([path, "ALLOW"]);
  });
});

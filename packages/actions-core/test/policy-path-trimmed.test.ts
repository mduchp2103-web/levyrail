// F14-18: a URL prefix is not compared with a path that a server may trim or split into another one
// (docs/lev-012/spec-policy-evaluator.md §3.3). Pure: no database and no tenant at this level.
import { describe, expect, it } from "vitest";
import { evaluatePolicy } from "../src/index.js";

const SITE = "https://site.example";
const HTTP = ["http.request"];
/** ALLOW for the whole host, and `effect` for one prefix. */
const decide = (effect: "DENY" | "REQUIRE_APPROVAL", prefix: string, path: string) =>
  evaluatePolicy(
    {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [
        {
          id: "host",
          effect: "ALLOW",
          when: { action_type: HTTP, target: { hosts: ["site.example"] } },
        },
        { id: "part", effect, when: { target: { url_prefixes: [`${SITE}${prefix}`] } } },
      ],
    },
    input(path),
  ).decision;
const input = (path: string) => ({
  action_type: "http.request",
  estimate: {
    state: "known",
    amount_micros: "1",
    currency: "USD",
    basis: "customer_estimate",
  } as const,
  target: { host: "site.example", url: `${SITE}${path}` },
  now: new Date("2027-03-10T12:00:30Z"),
});
/** ALLOW for one prefix only; anything else goes to a person. */
const allowed = (prefix: string, path: string) =>
  evaluatePolicy(
    {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [
        {
          id: "r",
          effect: "ALLOW",
          when: { action_type: HTTP, target: { url_prefixes: [`${SITE}${prefix}`] } },
        },
      ],
    },
    input(path),
  ).decision;

const TRIMMED = [
  "/admin%20",
  "/admin%20/users",
  "/%20admin",
  "/admin /x", // raw: the URL parser escapes it
  "/admin.",
  "/admin./users",
  "/admin...",
  "/admin%3Fx",
  "/admin%3fx=1",
  "/admin%23x",
  "/admin%3B",
  "/admin%3bx/users",
  "/public/..%3B/admin",
  "/public/..%20/admin",
  "/public/.../admin",
  "/admin%20?q=1",
];

describe("a path that a server may trim or split (F14-18)", () => {
  it.each(TRIMMED)("%j never passes a DENY or an approval rule on /admin", (path) => {
    expect(decide("DENY", "/admin", path)).toBe("DENY");
    expect(decide("REQUIRE_APPROVAL", "/admin", path)).toBe("REQUIRE_APPROVAL");
  });

  it("an ALLOW on a prefix does not take such a path below it", () => {
    for (const path of ["/public/a%20", "/public/a.", "/public/a%3Fb", "/public/%20a"])
      expect([path, allowed("/public/", path)]).toEqual([path, "REQUIRE_APPROVAL"]);
  });

  it("an entry that is itself in such a form holds a DENY and never an ALLOW", () => {
    for (const [prefix, path] of [
      ["/v1.", "/v1./x"],
      ["/a%20", "/a%20/x"],
      ["/s%3Fq", "/s%3Fq"],
    ] as const)
      expect([prefix, allowed(prefix, path), decide("DENY", prefix, path)]).toEqual([
        prefix,
        "REQUIRE_APPROVAL",
        "DENY",
      ]);
  });

  it("ordinary dots, spaces inside a name, dot segments and the query are compared as before", () => {
    for (const path of [
      "/public/a.html",
      "/public/.well-known/x",
      "/public/a%20b",
      "/public/v1.2/x",
      "/public/./x",
      "/public/a/../b",
      "/public/a?q=x.",
      "/public/a?q=%3F%23#z.",
    ])
      expect([path, allowed("/public/", path), decide("DENY", "/admin", path)]).toEqual([
        path,
        "ALLOW",
        "ALLOW",
      ]);
    expect(decide("DENY", "/admin", "/public/../admin/x")).toBe("DENY");
  });
});

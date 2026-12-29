// Attack file for `crossSite` (#2232, finding C4-F3): the rule that decides, before anything is
// counted, whether a start request came from a page of another site. The rule is written only in the doc
// comment of `crossSite` and in the commit message of the fix (e249ed521), not in an ADR: a browser that
// sends Sec-Fetch-Site is judged by it alone (only the exact word `same-origin` passes); an older one by
// its Origin, which must be exactly the app's own origin; a request with neither header passes (a tool,
// not a browser). A header matrix against a plain oracle whose own-origin table is written out by hand
// (not computed by the code's own URL parsing), then values of the headers, some of which a browser or a
// proxy would never send and `Headers` would trim or refuse, so this is a pure-function check. The route
// wiring (the call, the order of the two headers) is covered by `oauth-login-start-origin.pg.test.ts`;
// `Host` and `X-Forwarded-*` are not read by `crossSite`, and rightly: the own origin comes from
// configuration. Pure, no database.
import { describe, expect, it } from "vitest";
import { crossSite } from "../../src/auth/oauth-login.js";

const APP = "https://app.example.com";
/** The own origin of each configured app origin, by hand; undefined: not a URL. */
const OWN: Record<string, string | undefined> = {
  [APP]: APP,
  [`${APP}/`]: APP,
  [`${APP}/path?x=1#y`]: APP,
  [`${APP}:443`]: APP,
  "https://APP.example.com": APP,
  "http://localhost:5173": "http://localhost:5173",
  "https://app.example.com:8443": "https://app.example.com:8443",
  "https://xn--bcher-kva.example": "https://xn--bcher-kva.example",
  "https://bücher.example": "https://xn--bcher-kva.example",
  "": undefined,
  "app.example.com": undefined,
  "https://": undefined,
  "::": undefined,
};
const oracle = (sfs: string | undefined, origin: string | undefined, app: string): boolean => {
  if (sfs !== undefined) return sfs !== "same-origin";
  if (origin === undefined) return false;
  const own = OWN[app];
  return own === undefined ? true : origin !== own;
};

const SFS: (string | undefined)[] = [
  undefined,
  "same-origin",
  "same-site",
  "cross-site",
  "none",
  "",
  " same-origin",
  "same-origin ",
  "Same-Origin",
  "SAME-ORIGIN",
  "same-origin, cross-site",
  "cross-site, same-origin",
  "same-origin same-origin",
  "same-origin, same-origin", // a repeated header, as `Headers` joins it
  "same-origin\t",
  "same_origin",
  "sameorigin",
  "same-origin;x=1",
  "same-origin\u200b",
];
const ORIGINS: (string | undefined)[] = [
  undefined,
  APP,
  `${APP}/`,
  `${APP}:443`,
  `${APP}:8443`,
  ` ${APP}`,
  `${APP} `,
  `${APP}.`,
  "https://user:pw@app.example.com",
  "http://app.example.com",
  "null",
  "",
  " ",
  "https://app.example.com.evil.example",
  "https://evil.example/https://app.example.com",
  "https://evil.example#@app.example.com",
  "https://app.example.com@evil.example",
  "https://APP.EXAMPLE.COM",
  "https://app.example.com\u0000",
  "https://app.example.com, https://evil.example",
  "https://sub.app.example.com",
  "app.example.com",
  "file://",
];

describe("crossSite against the oracle", () => {
  it.each(Object.keys(OWN))("every header pair, app origin %s", (app) => {
    for (const s of SFS)
      for (const o of ORIGINS)
        expect(crossSite(s, o, app), JSON.stringify([s, o, app])).toBe(oracle(s, o, app));
  });

  it("a browser's own request: same-origin passes whatever Origin says; anything else is refused", () => {
    for (const o of ORIGINS) expect(crossSite("same-origin", o, APP)).toBe(false);
    for (const s of [
      "same-site",
      "cross-site",
      "none",
      "",
      "Same-Origin",
      "same-origin, cross-site",
    ])
      for (const o of [APP, undefined, "null"]) expect(crossSite(s, o, APP)).toBe(true);
  });

  it("with no Sec-Fetch-Site: only an Origin that is exactly the app's, or none at all, passes", () => {
    const passing = ORIGINS.filter((o) => !crossSite(undefined, o, APP));
    expect(passing).toEqual([undefined, APP]);
  });

  it("an app origin with a port, over http, or in Unicode: its own origin passes, near misses are refused", () => {
    for (const [app, own, refused] of [
      ["http://localhost:5173", "http://localhost:5173", ["http://localhost", "http://localhost:5174", "https://localhost:5173"]],
      ["https://app.example.com:8443", "https://app.example.com:8443", ["https://app.example.com", "https://app.example.com:443", "http://app.example.com:8443"]],
      ["https://xn--bcher-kva.example", "https://xn--bcher-kva.example", ["https://bücher.example", "http://xn--bcher-kva.example"]],
      ["https://bücher.example", "https://xn--bcher-kva.example", ["https://bücher.example"]],
    ] as [string, string, string[]][]) {
      expect(crossSite(undefined, own, app), app).toBe(false);
      for (const o of refused) expect(crossSite(undefined, o, app), `${app} vs ${o}`).toBe(true);
    }
  }); // prettier-ignore

  it("an app origin that is not a URL refuses every old-browser request that names an Origin", () => {
    for (const bad of ["", "app.example.com", "https://", "::"])
      for (const o of [APP, "null", ""])
        expect(crossSite(undefined, o, bad), JSON.stringify([bad, o])).toBe(true);
    // ... and still lets a request with neither header through, as documented
    expect(crossSite(undefined, undefined, "")).toBe(false);
  });

  it("3,000 seeded random pairs of headers agree with the oracle", () => {
    let seed = 25122026;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n); // the high bits: the low ones of this generator have short periods
    };
    const words = [
      "same-origin",
      "same-site",
      "cross-site",
      "none",
      ",",
      " ",
      "https://",
      "app.example.com",
      "evil.example",
      "null",
      ":443",
      "/",
      "@",
      "#",
    ];
    const make = () => Array.from({ length: rnd(5) }, () => words[rnd(words.length)]).join("");
    // a third of each header is a value that is exactly right, so that the accepting branches are reached too
    const header = (right: string) => (rnd(4) === 0 ? undefined : rnd(3) === 0 ? right : make());
    const seen = new Map<string, number>();
    for (let i = 0; i < 3000; i++) {
      const s = header("same-origin");
      const o = header(APP);
      const got = crossSite(s, o, APP);
      expect(got, JSON.stringify([s, o])).toBe(oracle(s, o, APP));
      const kind = `${s === undefined ? "no-sfs" : s === "same-origin" ? "same-origin" : "other-sfs"}:${got ? "refused" : "passed"}`;
      seen.set(kind, (seen.get(kind) ?? 0) + 1);
    }
    for (const k of ["no-sfs:passed", "no-sfs:refused", "same-origin:passed", "other-sfs:refused"])
      expect(seen.get(k) ?? 0, `${k} is reached`).toBeGreaterThan(50);
  });
});

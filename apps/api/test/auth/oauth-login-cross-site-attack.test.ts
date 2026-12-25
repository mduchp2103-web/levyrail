// Attack file for `crossSite` (#2232, finding C4-F3): the rule that decides, before anything is
// counted, whether a start request came from a page of another site. A header matrix against a
// plain oracle, then the shapes a hostile page or a proxy can produce: case, spaces, lists,
// empty values, look-alike origins, an app origin written in odd ways. Pure, no database.
import { describe, expect, it } from "vitest";
import { crossSite } from "../../src/auth/oauth-login.js";

const APP = "https://app.example.com";
const oracle = (sfs: string | undefined, origin: string | undefined, app: string): boolean => {
  if (sfs !== undefined) return sfs !== "same-origin";
  if (origin === undefined) return false;
  let own: string;
  try {
    own = new URL(app).origin;
  } catch {
    return true;
  }
  return origin !== own;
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
  "same-origin\t",
  "same_origin",
  "sameorigin",
  "same-origin;x=1",
  "\u0073ame-origin\u200b",
];
const ORIGINS: (string | undefined)[] = [
  undefined,
  APP,
  `${APP}/`,
  `${APP}:443`,
  `${APP}:8443`,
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
  it.each([APP, `${APP}/`, `${APP}/path?x=1#y`, `${APP}:443`, "https://APP.example.com"])(
    "every header pair, app origin %s",
    (app) => {
      for (const s of SFS)
        for (const o of ORIGINS)
          expect(crossSite(s, o, app), JSON.stringify([s, o, app])).toBe(oracle(s, o, app));
    },
  );

  it("a browser's own request: same-origin passes whatever Origin says; anything else is cross-site", () => {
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

  it("an app origin that is not a URL refuses every old-browser request that names an Origin", () => {
    for (const bad of ["", "app.example.com", "https://", "::"])
      for (const o of [APP, "null", ""])
        expect(crossSite(undefined, o, bad), JSON.stringify([bad, o])).toBe(true);
    // ... and still lets a request with neither header through, as documented
    expect(crossSite(undefined, undefined, "")).toBe(false);
  });

  it("2,000 seeded random pairs of headers agree with the oracle", () => {
    let seed = 25122026;
    const rnd = (n: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % n;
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
    for (let i = 0; i < 2000; i++) {
      const s = rnd(4) === 0 ? undefined : make();
      const o = rnd(4) === 0 ? undefined : make();
      expect(crossSite(s, o, APP), JSON.stringify([s, o])).toBe(oracle(s, o, APP));
    }
  });
});

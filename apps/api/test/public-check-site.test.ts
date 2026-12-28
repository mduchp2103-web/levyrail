// ADR-038 §2.7: the site of a check is its registrable domain, never looser than the public suffix list.
import { describe, expect, it } from "vitest";
import { registrableDomain, siteHost } from "../src/public-check-site.js";

describe("the site of a check", () => {
  it("is the last two labels, so the names of one domain are one site", () => {
    for (const h of ["example.com", "www.example.com", "a.example.com", "b.c.d.example.com"])
      expect(registrableDomain(h)).toBe("example.com");
  });

  it("is the last three under a known two-label ending", () => {
    expect(registrableDomain("www.bbc.co.uk")).toBe("bbc.co.uk");
    expect(registrableDomain("news.bbc.co.uk")).toBe("bbc.co.uk");
    expect(registrableDomain("shop.example.com.au")).toBe("example.com.au");
    for (const e of ["com.pl", "net.pl", "org.pl", "edu.pl", "gov.pl"])
      expect(registrableDomain(`x.y.${e}`)).toBe(`y.${e}`);
    // A country's endings are not one site (C15's R10-C15-5).
    for (const e of ["com.vn", "gov.vn", "co.id", "co.il", "ac.th", "go.jp", "or.kr"])
      expect(registrableDomain(`www.shop.${e}`)).toBe(`shop.${e}`);
    // Two sites of one ending are two sites, not one.
    expect(registrableDomain("a.co.uk")).not.toBe(registrableDomain("b.co.uk"));
  });

  it("is never looser than the public suffix list: a shared suffix it does not know is one site", () => {
    // The list would give each of these its own site; here they share one, so a count can only be hit sooner.
    expect(registrableDomain("alice.github.io")).toBe("github.io");
    expect(registrableDomain("bob.github.io")).toBe("github.io");
    expect(registrableDomain("x.vercel.app")).toBe("vercel.app");
  });

  it("drops a leading www and a trailing dot, and folds case; a bare name stays", () => {
    expect(siteHost("WWW.Example.COM.")).toBe("example.com");
    expect(registrableDomain("localhost")).toBe("localhost");
    // Never a single label: stripping the `www.` of `www.com` would leave `com`.
    expect(registrableDomain("www.com")).toBe("www.com");
    expect(registrableDomain("example.com")).toBe("example.com");
    expect(registrableDomain("xn--e1afmkfd.xn--p1ai")).toBe("xn--e1afmkfd.xn--p1ai");
  });
});

// ADR-005 §13: the counted address, with the three sources behind one function. Two visitors (A, B)
// behind one proxy chain: the chain alone cannot tell them apart; the header and the forwarder can. A caller
// cannot choose its address through the forwarder (it needs the secret); through the header it can only on a
// path with no edge that overwrites the header, which is the documented limit of variant (a).
import { describe, expect, it } from "vitest";
import {
  CHAIN_SOURCE,
  FORWARDED_ADDRESS_HEADER,
  FORWARDER_HEADER,
  type ClientAddressInput,
  clientAddressSourceOf,
  countedClientAddress,
  forwarderSource,
} from "../../src/auth/client-address.js";

const SECRET = "f".repeat(40);
/** [visitor, the web's own proxy, the edge]: what the API sees through the web's rewrite (§13). */
const chainOf = (visitor: string) => `${visitor}, 10.0.0.9, 10.0.0.1`;
const input = (
  over: Partial<ClientAddressInput> & { headers?: Record<string, string> } = {},
): ClientAddressInput => {
  const headers = over.headers ?? {};
  return {
    source: CHAIN_SOURCE,
    hops: 2,
    forwardedFor: chainOf("198.51.100.7"),
    socketAddress: "10.0.0.1",
    header: (n) => headers[n],
    ...over,
  };
};

describe("chain (the default): as it has always counted", () => {
  it("counts the entry hops from the right: through the web that is the web's own proxy, for everyone", () => {
    const a = countedClientAddress(input({ forwardedFor: chainOf("198.51.100.7") }));
    const b = countedClientAddress(input({ forwardedFor: chainOf("203.0.113.9") }));
    expect(a).toEqual({ ok: true, ip: "10.0.0.9", mismatch: false });
    expect(b).toEqual(a);
  });
  it("with no hops the socket; a chain shorter than the hops gives null", () => {
    expect(countedClientAddress(input({ hops: 0 }))).toEqual({
      ok: true,
      ip: "10.0.0.1",
      mismatch: false,
    });
    expect(countedClientAddress(input({ forwardedFor: "198.51.100.7" }))).toEqual({
      ok: true,
      ip: null,
      mismatch: false,
    });
  });
  it("ignores both new headers", () => {
    const r = countedClientAddress(
      input({ headers: { "true-client-ip": "1.2.3.4", [FORWARDED_ADDRESS_HEADER]: "5.6.7.8" } }),
    );
    expect(r).toEqual({ ok: true, ip: "10.0.0.9", mismatch: false });
  });
});

describe.each(["true-client-ip", "cf-connecting-ip"] as const)(
  "header source: %s, the chain otherwise",
  (name) => {
    const source = { kind: "header", header: name } as const;
    const other = name === "true-client-ip" ? "cf-connecting-ip" : "true-client-ip";
    it("two visitors behind one chain are two addresses", () => {
      const at = (v: string) => countedClientAddress(input({ source, headers: { [name]: v } }));
      expect(at("198.51.100.7")).toEqual({ ok: true, ip: "198.51.100.7", mismatch: false });
      expect(at("203.0.113.9")).toEqual({ ok: true, ip: "203.0.113.9", mismatch: false });
      expect(at("  198.51.100.7  ")).toMatchObject({ ip: "198.51.100.7" });
      expect(at("2001:DB8::5")).toMatchObject({ ip: "2001:db8::5" });
    });
    it("an absent value counts the chain; a present value that is no address counts the chain and is flagged", () => {
      expect(countedClientAddress(input({ source, headers: {} }))).toEqual({
        ok: true,
        ip: "10.0.0.9",
        mismatch: false,
      });
      for (const bad of ["", "not-an-ip", "1.2.3.4:80", "fe80::1%eth0", "198.51.100.7, 10.0.0.9"])
        expect(countedClientAddress(input({ source, headers: { [name]: bad } }))).toEqual({
          ok: true,
          ip: "10.0.0.9",
          mismatch: bad !== "",
        });
      expect(
        countedClientAddress(input({ source, headers: { [name]: "::ffff:198.51.100.7" } })),
      ).toMatchObject({ ip: "198.51.100.7" });
    });
    it("only the named header is read", () => {
      expect(
        countedClientAddress(input({ source, headers: { [other]: "1.2.3.4" } })),
      ).toMatchObject({ ip: "10.0.0.9" });
    });
  },
);

describe("forwarder source: the address counts only with the secret", () => {
  const source = forwarderSource(SECRET);
  const headers = (secret: string | undefined, address: string | undefined) => ({
    ...(secret === undefined ? {} : { [FORWARDER_HEADER]: secret }),
    ...(address === undefined ? {} : { [FORWARDED_ADDRESS_HEADER]: address }),
  });
  it("the right secret: the named address, whatever the chain says; two visitors are two addresses", () => {
    const at = (v: string) => countedClientAddress(input({ source, headers: headers(SECRET, v) }));
    expect(at("198.51.100.7")).toEqual({ ok: true, ip: "198.51.100.7", mismatch: false });
    expect(at("2001:db8::5")).toMatchObject({ ip: "2001:db8::5" });
  });
  it("the named address is trimmed, lower-cased and a mapped IPv4 address is its IPv4 form", () => {
    const at = (v: string) => countedClientAddress(input({ source, headers: headers(SECRET, v) }));
    expect(at("  198.51.100.7 ")).toMatchObject({ ip: "198.51.100.7" });
    expect(at("2001:DB8::5")).toMatchObject({ ip: "2001:db8::5" });
    expect(at("::ffff:198.51.100.7")).toMatchObject({ ip: "198.51.100.7" });
  });
  it("a wrong secret (any length) or none: both headers ignored, the chain is counted; a wrong one is flagged", () => {
    for (const wrong of ["x", `${SECRET}x`, SECRET.slice(1), "é".repeat(40)])
      expect(countedClientAddress(input({ source, headers: headers(wrong, "1.2.3.4") }))).toEqual({
        ok: true,
        ip: "10.0.0.9",
        mismatch: true,
      });
    expect(countedClientAddress(input({ source, headers: headers(undefined, "1.2.3.4") }))).toEqual(
      {
        ok: true,
        ip: "10.0.0.9",
        mismatch: false,
      },
    );
  });
  it("the right secret with an address that is none is a refusal, never the chain", () => {
    for (const bad of [undefined, "", "nope", "1.2.3.4, 5.6.7.8", "fe80::1%eth0"])
      expect(countedClientAddress(input({ source, headers: headers(SECRET, bad) }))).toEqual({
        ok: false,
        reason: "forwarded_address_invalid",
      });
  });
  it("the result never holds a header value or the secret", () => {
    const r = JSON.stringify(
      countedClientAddress(input({ source, headers: headers("wrong-secret-canary", "1.2.3.4") })),
    );
    expect(r).not.toContain("canary");
    expect(r).not.toContain("1.2.3.4");
  });
});

describe("LEVYRAIL_CLIENT_ADDRESS_SOURCE and LEVYRAIL_WEB_FORWARD_SECRET", () => {
  const env = (source?: string, secret?: string) => ({
    ...(source === undefined ? {} : { LEVYRAIL_CLIENT_ADDRESS_SOURCE: source }),
    ...(secret === undefined ? {} : { LEVYRAIL_WEB_FORWARD_SECRET: secret }),
  });
  it("unset, empty or chain is the default; the two header names are accepted", () => {
    for (const v of [undefined, "", "chain"])
      expect(clientAddressSourceOf(env(v), [])).toEqual(CHAIN_SOURCE);
    for (const h of ["true-client-ip", "cf-connecting-ip"])
      expect(clientAddressSourceOf(env(h), [])).toEqual({ kind: "header", header: h });
  });
  it("a typo is refused, not read as chain", () => {
    for (const v of ["Chain", "forwarded", "true", "x-real-ip"])
      expect(() => clientAddressSourceOf(env(v), [])).toThrow(RangeError);
  });
  it("forwarder needs the secret, and the message names the variable only", () => {
    expect(() => clientAddressSourceOf(env("forwarder"), [])).toThrow(
      /LEVYRAIL_WEB_FORWARD_SECRET/,
    );
    expect(clientAddressSourceOf(env("forwarder", SECRET), ["other"]).kind).toBe("forwarder");
  });
  it("a set secret is checked whatever the source: 32 visible ASCII characters, different from the others", () => {
    for (const source of [undefined, "chain", "forwarder"]) {
      expect(() => clientAddressSourceOf(env(source, "s".repeat(31)), [])).toThrow(
        /32 visible ASCII/,
      );
      expect(() => clientAddressSourceOf(env(source, `${"s".repeat(32)}\n`), [])).toThrow(
        /visible ASCII/,
      );
      expect(() => clientAddressSourceOf(env(source, ` ${"s".repeat(32)}`), [])).toThrow(
        /visible ASCII/,
      );
      expect(() => clientAddressSourceOf(env(source, "é".repeat(40)), [])).toThrow(/visible ASCII/);
      expect(() => clientAddressSourceOf(env(source, SECRET), [SECRET])).toThrow(/must differ/);
    }
    expect(() => clientAddressSourceOf(env("chain", "s".repeat(32)), [])).not.toThrow();
  });
  it("the message never holds the value", () => {
    for (const bad of ["short-canary", "canary-with-space ".repeat(3)])
      try {
        clientAddressSourceOf(env("forwarder", bad), []);
        throw new Error("did not throw");
      } catch (e) {
        expect(String(e)).toMatch(/LEVYRAIL_WEB_FORWARD_SECRET/);
        expect(String(e)).not.toContain("canary");
      }
    try {
      clientAddressSourceOf(env("forwarder", SECRET), [SECRET]);
      throw new Error("did not throw");
    } catch (e) {
      expect(String(e)).not.toContain(SECRET);
    }
  });
  it("an empty secret is unset", () => {
    expect(clientAddressSourceOf(env("chain", ""), [])).toEqual(CHAIN_SOURCE);
    expect(() => clientAddressSourceOf(env("forwarder", ""), [])).toThrow(/must be set/);
  });
});

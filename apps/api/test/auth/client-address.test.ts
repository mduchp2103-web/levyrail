// ADR-005 §13: the counted address, with the three sources behind one function. Two visitors (A, B)
// behind one proxy chain: the chain alone cannot tell them apart; the header and the forwarder can, and a
// caller cannot choose its own address through either.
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

describe("header source: the edge's own header, the chain otherwise", () => {
  const source = { kind: "header", header: "true-client-ip" } as const;
  it("two visitors behind one chain are two addresses", () => {
    const at = (v: string) =>
      countedClientAddress(input({ source, headers: { "true-client-ip": v } }));
    expect(at("198.51.100.7")).toEqual({ ok: true, ip: "198.51.100.7", mismatch: false });
    expect(at("203.0.113.9")).toEqual({ ok: true, ip: "203.0.113.9", mismatch: false });
  });
  it("an absent or invalid value counts the chain; IPv6 and mapped forms are one form", () => {
    for (const bad of [undefined, "", "not-an-ip", "1.2.3.4:80", "fe80::1%eth0"])
      expect(
        countedClientAddress(
          input({ source, headers: bad === undefined ? {} : { "true-client-ip": bad } }),
        ),
      ).toEqual({ ok: true, ip: "10.0.0.9", mismatch: false });
    expect(
      countedClientAddress(input({ source, headers: { "true-client-ip": "::ffff:198.51.100.7" } })),
    ).toMatchObject({ ip: "198.51.100.7" });
  });
  it("only the named header is read", () => {
    expect(
      countedClientAddress(input({ source, headers: { "cf-connecting-ip": "1.2.3.4" } })),
    ).toMatchObject({ ip: "10.0.0.9" });
  });
});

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
  it("unset, empty or chain is the default; the two header names are accepted", () => {
    for (const v of [undefined, "", "chain"])
      expect(clientAddressSourceOf({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: v }, [])).toEqual(
        CHAIN_SOURCE,
      );
    expect(clientAddressSourceOf({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "true-client-ip" }, [])).toEqual(
      {
        kind: "header",
        header: "true-client-ip",
      },
    );
    expect(
      clientAddressSourceOf({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "cf-connecting-ip" }, []),
    ).toEqual({
      kind: "header",
      header: "cf-connecting-ip",
    });
  });
  it("a typo is refused, not read as chain", () => {
    for (const v of ["Chain", "forwarded", "true", "x-real-ip"])
      expect(() => clientAddressSourceOf({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: v }, [])).toThrow(
        RangeError,
      );
  });
  it("forwarder needs a secret of 32 bytes, different from the others; the message names the variable only", () => {
    const env = (secret?: string) => ({
      LEVYRAIL_CLIENT_ADDRESS_SOURCE: "forwarder",
      ...(secret === undefined ? {} : { LEVYRAIL_WEB_FORWARD_SECRET: secret }),
    });
    expect(() => clientAddressSourceOf(env(), [])).toThrow(/LEVYRAIL_WEB_FORWARD_SECRET/);
    expect(() => clientAddressSourceOf(env("short-canary"), [])).toThrow(
      /LEVYRAIL_WEB_FORWARD_SECRET/,
    );
    expect(() => clientAddressSourceOf(env(SECRET), [SECRET])).toThrow(/must differ/);
    try {
      clientAddressSourceOf(env("short-canary"), []);
    } catch (e) {
      expect(String(e)).not.toContain("canary");
    }
    expect(clientAddressSourceOf(env(SECRET), ["other"]).kind).toBe("forwarder");
  });
  it("the secret is not read for the other sources", () => {
    expect(
      clientAddressSourceOf(
        { LEVYRAIL_CLIENT_ADDRESS_SOURCE: "chain", LEVYRAIL_WEB_FORWARD_SECRET: "x" },
        [],
      ),
    ).toEqual(CHAIN_SOURCE);
  });
});

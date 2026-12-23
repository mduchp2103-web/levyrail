// ADR-032 §3.5: attack cases for the hash of `expected` and the key it uses (C10, independent
// tester). The hash is what lets a stored verification be compared without storing the caller's
// content, so two different `expected` must never share a hash, one `expected` must hash the same
// however it was spelled in JSON, and the key must never leave through an error.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  OTHER_KEY_VARIABLES,
  VerifyHashKeyError,
  expectedSha256,
  verifyHashKeyFromEnv,
} from "../src/verification-ports.js";

const KEY_HEX = "00112233445566778899aabbccddeeff".repeat(2);
const KEY = new Uint8Array(Buffer.from(KEY_HEX, "hex"));
const ORG_A = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
const ORG_B = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c";
const h = (e: Record<string, unknown>, org = ORG_A, key = KEY) => expectedSha256(key, org, e);
const parse = (s: string) => JSON.parse(s) as Record<string, unknown>;

/** HKDF-SHA256 written out from HMAC alone (RFC 5869), apart from node's hkdfSync. */
function hkdf(ikm: Uint8Array, info: Buffer): Buffer {
  const prk = createHmac("sha256", Buffer.alloc(32)).update(ikm).digest();
  return createHmac("sha256", prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest();
}

describe("expectedSha256: the derivation, written again from the ADR", () => {
  it("equals an HKDF written from HMAC and the ADR's label, for many orgs and bodies", () => {
    const label = Buffer.from("levyrail/verification-expected/v1\0", "utf8");
    let n = 0;
    for (const org of [
      ORG_A,
      ORG_B,
      "00000000-0000-7000-8000-000000000000",
      "ffffffff-ffff-7fff-bfff-ffffffffffff",
    ]) {
      for (const e of [{}, { a: 1 }, { title: "x" }, { t: "é", n: [1, 2, { z: null }] }]) {
        const k = hkdf(KEY, Buffer.concat([label, Buffer.from(org.replaceAll("-", ""), "hex")]));
        // the canonical text of these bodies is plain JSON with sorted keys
        const text = JSON.stringify(e, Object.keys(e).sort());
        const same = JSON.stringify(e) === text;
        if (!same) continue;
        expect(h(e, org), `${org} ${text}`).toBe(
          createHmac("sha256", k).update(text).digest("hex"),
        );
        n++;
      }
    }
    expect(n).toBeGreaterThanOrEqual(12);
  });
});

describe("expectedSha256: one body, one hash; two bodies, two hashes", () => {
  it("key order and whitespace of the source JSON never change the hash", () => {
    const a = parse('{"title":"Launch","parent":{"id":"p1","kind":"page"},"tags":["a","b"]}');
    const b = parse(
      ' {\n "tags" : ["a","b"], "parent":{"kind":"page","id":"p1"},\t"title":"Launch" } ',
    );
    expect(h(a)).toBe(h(b));
    // an array's order is its meaning
    expect(h(parse('{"tags":["a","b"]}'))).not.toBe(h(parse('{"tags":["b","a"]}')));
  });

  it("a member named __proto__ is part of the body: it changes the hash (no collision with its absence)", () => {
    const plain = parse('{"title":"x"}');
    const proto = parse('{"__proto__":{"admin":true},"title":"x"}');
    expect(Object.keys(proto)).toContain("__proto__");
    expect(h(proto)).not.toBe(h(plain));
    expect(h(parse('{"__proto__":{"a":1},"title":"x"}'))).not.toBe(h(proto));
    for (const name of ["constructor", "toString", "hasOwnProperty", "prototype"])
      expect(h(parse(`{"${name}":1,"title":"x"}`)), name).not.toBe(h(plain));
  });

  it("values that differ in type or in a digit do not collide", () => {
    const pairs: [string, string][] = [
      ['{"a":1}', '{"a":"1"}'],
      ['{"a":true}', '{"a":"true"}'],
      ['{"a":null}', '{"a":"null"}'],
      ['{"a":null}', "{}"],
      ['{"a":[]}', '{"a":{}}'],
      ['{"a":[]}', '{"a":""}'],
      ['{"a":1}', '{"a":1.5}'],
      ['{"a":0}', '{"a":false}'],
      ['{"a":"\\u00e9"}', '{"a":"e\\u0301"}'], // NFC and NFD are two bodies: the hash does not decide they are one
      ['{"a":"b"}', '{"b":"a"}'],
      ['{"a":"b","c":"d"}', '{"a":"bc","d":""}'],
      ['{"a b":1}', '{"a":{"b":1}}'],
    ];
    for (const [x, y] of pairs) expect(h(parse(x)), `${x} vs ${y}`).not.toBe(h(parse(y)));
  });

  it("numbers have one spelling: 1, 1.0, 1e0 and 10e-1 are one value; -0 is 0", () => {
    const one = h(parse('{"a":1}'));
    for (const s of ['{"a":1.0}', '{"a":1e0}', '{"a":10e-1}', '{"a":0.1e1}'])
      expect(h(parse(s)), s).toBe(one);
    expect(h(parse('{"a":-0}'))).toBe(h(parse('{"a":0}')));
  });

  it("a body that cannot be canonical is refused, never hashed as something else", () => {
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    // a lone surrogate is no text: the canonical form refuses it, so it cannot share a hash with U+FFFD
    for (const lone of ['{"a":"\\ud800"}', '{"\\udc00":1}'])
      expect(() => h(parse(lone)), lone).toThrow(TypeError);
    for (const bad of [loop, { a: Number.NaN }, { a: Number.POSITIVE_INFINITY }, { a: 10n }]) {
      expect(() => h(bad)).toThrow();
    }
  });

  it("an org id has one spelling that hashes: dashed or not is one org, any other form is refused", () => {
    const e = { title: "x" };
    expect(h(e, ORG_A.replaceAll("-", ""))).toBe(h(e, ORG_A));
    for (const bad of [
      "",
      ORG_A.toUpperCase(),
      ` ${ORG_A}`,
      `${ORG_A}\n`,
      ORG_A.slice(1),
      `${ORG_A}0`,
      `{${ORG_A}}`,
      "org-1",
      "g".repeat(32),
    ])
      expect(() => h(e, bad), JSON.stringify(bad)).toThrow(RangeError);
  });

  it("two orgs, and two keys, never share a hash for one body, whatever the body", () => {
    const seen = new Set<string>();
    for (const e of [{}, { a: 1 }, { title: "x" }, { title: "y" }]) {
      for (const org of [ORG_A, ORG_B]) {
        for (const key of [KEY, new Uint8Array(32).fill(7)]) {
          const v = h(e, org, key);
          expect(v).toMatch(/^[0-9a-f]{64}$/);
          expect(seen.has(v), JSON.stringify(e)).toBe(false);
          seen.add(v);
        }
      }
    }
  });

  it("an all-zero key is accepted today: the start-up guard against a placeholder key is still to come (C13, 8010170148)", () => {
    // Pinned as it is, not as it should be. An all-zero key is the classic placeholder left in an
    // environment, and anyone who has read the ADR could then compute every org's expected_sha256.
    // When the reader refuses it, this case flips to a refusal (a rule 9 edit, one line).
    expect(verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: "00".repeat(32) })).toEqual(
      new Uint8Array(32),
    );
    // not configured at all (unset or empty) is "no key", and the route then answers 503
    expect(verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: "" })).toBeUndefined();
    expect(verifyHashKeyFromEnv({})).toBeUndefined();
  });
});

describe("LEVYRAIL_VERIFY_HASH_KEY: spellings that are refused, and errors that stay quiet", () => {
  it.each([
    ["a 0x prefix", `0x${KEY_HEX}`],
    ["a trailing newline", `${KEY_HEX}\n`],
    ["quotes", `"${KEY_HEX}"`],
    ["dashes", KEY_HEX.replace(/(.{8})/g, "$1-")],
    ["a NUL", `${KEY_HEX}\u0000`],
    ["fullwidth digits", KEY_HEX.replace(/0/g, "\uFF10")],
    ["63 digits", KEY_HEX.slice(1)],
    ["65 digits", `${KEY_HEX}0`],
    ["base64 of the key", Buffer.from(KEY_HEX, "hex").toString("base64")],
    ["the key twice", KEY_HEX + KEY_HEX],
  ])("%s is refused", (_n, v) => {
    expect(() => verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: v })).toThrow(VerifyHashKeyError);
  });

  it("no error carries the key or the other key's value, in its message, name or cause", () => {
    const other = "Other-Secret-Canary-Zq8Wm3Yt6Lx1";
    for (const env of [
      { LEVYRAIL_VERIFY_HASH_KEY: "Not-Hex-Canary-Pv5Rn2Kd9Jc7" },
      ...OTHER_KEY_VARIABLES.map((n) => ({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX, [n]: KEY_HEX })),
      ...OTHER_KEY_VARIABLES.map((n) => ({
        LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX,
        [n]: Buffer.from(KEY_HEX, "hex").toString("base64"),
      })),
    ]) {
      let err: unknown;
      try {
        verifyHashKeyFromEnv({ LEVYRAIL_PII_KEK: other, ...env });
      } catch (e) {
        err = e;
      }
      // each of these envs is a refusal: a check that went missing would leave no error to read
      expect(err, JSON.stringify(Object.keys(env))).toBeInstanceOf(VerifyHashKeyError);
      const text = JSON.stringify(err, Object.getOwnPropertyNames(err));
      expect(text).not.toContain(KEY_HEX);
      expect(text).not.toContain(other);
      expect(text).not.toContain("Canary");
      expect(text).not.toContain(Buffer.from(KEY_HEX, "hex").toString("base64"));
    }
  });

  it("a distinct key in every other variable, in any form, is accepted", () => {
    const other = Buffer.alloc(32, 9);
    const forms = [other.toString("hex"), other.toString("base64"), other.toString("base64url")];
    for (const name of OTHER_KEY_VARIABLES)
      for (const f of forms)
        expect(
          verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX, [name]: f }),
          name,
        ).toEqual(KEY);
  });
});

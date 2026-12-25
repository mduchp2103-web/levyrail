// Attack file for the six-digit sign-in code (ADR-005b §2.1, the pure parts of #2200): the stored form
// against values computed by an independent implementation (Python hmac/hashlib, RFC 5869 by hand),
// the forms of a "code" that must never pass, the separator, the secret, and what the e-mail may hold.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isSignInCode,
  newSignInCode,
  signInCodeHmac,
  signInCodeKey,
  signInMessageWithCode,
} from "../../src/auth/sign-in-code.js";

const SECRET = "a".repeat(40);

// Computed outside this code base: HKDF-SHA256(secret, salt = empty, info = "signin-code-v1", 32), then
// HMAC-SHA256(key, email || 0x00 || code), in Python.
const VECTORS: readonly {
  secret: string;
  email: string;
  code: string;
  key: string;
  hmac: string;
}[] = [
  {
    secret: "a".repeat(40),
    email: "ann@example.com",
    code: "012345",
    key: "02597ac63c547220",
    hmac: "2068f5f41cda4c013ea23cc6393d3374b5497dd78173c6f26ba531aaa85e6738",
  },
  {
    secret: "S3cr3t-".repeat(6),
    email: "b@x.test",
    code: "999999",
    key: "b2e9043d33bc6a8f",
    hmac: "cb41b408717735f75fdf851fa83e4be03457d54edaeea19242a8f7b1d2cf808c",
  },
  {
    secret: "é".repeat(16),
    email: "ünï@çode.test",
    code: "000000",
    key: "f2ef2b018d79e243",
    hmac: "91a56320875e65d6cab7131a662d4785999443bd5c9f9341c512f3428e7bc688",
  },
  {
    secret: "a".repeat(32),
    email: "a@b\u0000",
    code: "123456",
    key: "0b57ad48d5e3772c",
    hmac: "d331d1531c5fe84ba63a3b52395265c04439ed6066bf88941d22f8c770d6763f",
  },
];

describe("the stored form agrees with an independent implementation", () => {
  it.each(VECTORS)("vector for $email / $code", (v) => {
    expect(signInCodeKey(v.secret).toString("hex").startsWith(v.key)).toBe(true);
    expect(signInCodeHmac(v.secret, v.email, v.code).toString("hex")).toBe(v.hmac);
  });

  it("the key is 32 bytes and the secret is used as UTF-8 bytes, not as characters", () => {
    expect(signInCodeKey(SECRET)).toHaveLength(32);
    // 16 two-byte characters are 32 bytes (long enough); 31 ASCII characters are not.
    expect(() => signInCodeKey("é".repeat(16))).not.toThrow();
    expect(() => signInCodeKey("a".repeat(31))).toThrow(RangeError);
    expect(() => signInCodeKey("é".repeat(15))).toThrow(RangeError);
    expect(() => signInCodeKey("")).toThrow(RangeError);
  });
});

describe("what is a code", () => {
  const BAD: readonly unknown[] = [
    "",
    " ",
    "12345",
    "1234567",
    "12345a",
    "a12345",
    "12 345",
    " 123456",
    "123456 ",
    "123456\n",
    "\n123456",
    "123456\r",
    "123456\u0000",
    "12345\u0660",
    "\u0661\u0662\u0663\u0664\u0665\u0666",
    "\uff11\uff12\uff13\uff14\uff15\uff16",
    "１２３４５６",
    "+12345",
    "-12345",
    "1.2345",
    "1e5000",
    "0x1234",
    "123_456",
    "123-456",
    "٠٠٠٠٠٠",
    "123456123456",
    "000000\u200b",
    "\u200b000000",
    123456,
    0,
    123456n,
    null,
    undefined,
    true,
    [],
    ["123456"],
    { toString: () => "123456" },
    new String("123456"),
  ];
  it.each(BAD.map((x, i) => [i, x] as const))(
    "bad form %i is not a code and cannot be stored or sent",
    (_i, x) => {
      expect(isSignInCode(x)).toBe(false);
      expect(() => signInCodeHmac(SECRET, "a@b.test", x as string)).toThrow(RangeError);
      expect(() =>
        signInMessageWithCode("a@b.test", "https://app.example.com", "T", x as string),
      ).toThrow(RangeError);
    },
  );

  it("every code from 000000 to 999999 sampled at the edges is accepted exactly as six digits", () => {
    for (const c of ["000000", "000001", "099999", "100000", "999998", "999999", "012345"]) {
      expect(isSignInCode(c)).toBe(true);
    }
  });

  it("a drawn code is always a code, and draws are not constant", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const c = newSignInCode();
      expect(isSignInCode(c)).toBe(true);
      seen.add(c);
    }
    expect(seen.size).toBeGreaterThan(1900);
  });
});

describe("the stored form keeps things apart", () => {
  it("the separator: the same concatenation split at another place gives another value", () => {
    const a = signInCodeHmac(SECRET, "a@b", "123456").toString("hex");
    const b = signInCodeHmac(SECRET, "a@b1", "234561").toString("hex");
    const c = signInCodeHmac(SECRET, "a@b12", "345612").toString("hex");
    expect(new Set([a, b, c]).size).toBe(3);
    // and it is the 0x00 separator, not a plain concatenation, that is hashed
    const key = signInCodeKey(SECRET);
    const plain = createHmac("sha256", key).update("a@b123456", "utf8").digest("hex");
    expect(a).not.toBe(plain);
  });

  it("an address with the separator inside cannot collide with a shorter address and a code", () => {
    const x = signInCodeHmac(SECRET, "a@b\u0000123456", "654321").toString("hex");
    const y = signInCodeHmac(SECRET, "a@b", "123456").toString("hex");
    expect(x).not.toBe(y);
  });

  it("the address is used as given: the caller normalises, so case and spaces change the value", () => {
    const base = signInCodeHmac(SECRET, "ann@example.com", "111111").toString("hex");
    for (const other of [
      "Ann@example.com",
      "ann@example.com ",
      " ann@example.com",
      "ann@EXAMPLE.com",
      "ann+x@example.com",
    ]) {
      expect(signInCodeHmac(SECRET, other, "111111").toString("hex")).not.toBe(base);
    }
  });

  it("two secrets, two codes and two addresses never share a stored form (a sampled grid)", () => {
    const seen = new Map<string, string>();
    for (const secret of [SECRET, "b".repeat(40), `${"a".repeat(39)}b`]) {
      for (const email of ["a@b.test", "c@d.test", "a@b.tesu"]) {
        for (const code of ["000000", "000001", "100000", "999999"]) {
          const h = signInCodeHmac(secret, email, code).toString("hex");
          const label = `${secret.slice(-2)}|${email}|${code}`;
          expect(seen.has(h), `${label} collides with ${seen.get(h)}`).toBe(false);
          seen.set(h, label);
        }
      }
    }
    expect(seen.size).toBe(36);
  });

  it("the stored form is 32 bytes and never holds the digits, the address or the key", () => {
    const h = signInCodeHmac(SECRET, "ann@example.com", "123456");
    expect(h).toHaveLength(32);
    const hex = h.toString("hex");
    expect(hex).not.toContain("123456");
    expect(h.includes(Buffer.from("123456"))).toBe(false);
    expect(h.includes(Buffer.from("ann@example.com"))).toBe(false);
    expect(h.equals(signInCodeKey(SECRET))).toBe(false);
  });

  it("the code key is not the secret, and the code key and a receipt-style label never match", () => {
    const k = signInCodeKey(SECRET);
    expect(k.equals(Buffer.from(SECRET, "utf8").subarray(0, 32))).toBe(false);
    expect(k.equals(createHmac("sha256", Buffer.alloc(0)).update(SECRET).digest())).toBe(false);
  });
});

describe("the e-mail", () => {
  const ORIGIN = "https://app.example.com";
  const TOKEN = "tok_ABCDEFGHIJKLMNOPQRSTUV";

  it("the code is only in the body; the subject and the link never hold it", () => {
    const m = signInMessageWithCode("ann@example.com", ORIGIN, TOKEN, "482915");
    expect(m.subject).not.toMatch(/\d{6}/);
    expect(m.text).toContain("482915");
    const link = m.text.match(/https?:\/\/\S+/g) ?? [];
    expect(link).toEqual([`${ORIGIN}/auth/callback#token=${TOKEN}`]);
    expect(link.join(" ")).not.toContain("482915");
    expect(m.to).toBe("ann@example.com");
  });

  it("the token is in the fragment, so no query string and no second place carries it", () => {
    const m = signInMessageWithCode("ann@example.com", ORIGIN, TOKEN, "000000");
    expect(m.text.split(TOKEN)).toHaveLength(2);
    expect(m.text).not.toMatch(/\?[^\s]*token/);
    expect(m.text).toContain("#token=");
  });

  it("the same text for a known and a new address except the address itself (no enumeration)", () => {
    const a = signInMessageWithCode("known@example.com", ORIGIN, TOKEN, "123456");
    const b = signInMessageWithCode("fresh@example.org", ORIGIN, TOKEN, "123456");
    expect(a.subject).toBe(b.subject);
    expect(a.text).toBe(b.text);
  });

  it("the text says the code is secret, says Levyrail never asks for it and names no secret", () => {
    const m = signInMessageWithCode("ann@example.com", ORIGIN, TOKEN, "123456");
    expect(m.text).toMatch(/do not give it to anyone/i);
    expect(m.text).toMatch(/never asks you for it/i);
    expect(m.text).not.toContain(SECRET);
    expect(m.text).not.toContain(
      signInCodeHmac(SECRET, "ann@example.com", "123456").toString("hex"),
    );
  });

  it("a leading-zero code keeps its zeros in the text", () => {
    const m = signInMessageWithCode("ann@example.com", ORIGIN, TOKEN, "000042");
    expect(m.text).toContain("000042");
  });
});

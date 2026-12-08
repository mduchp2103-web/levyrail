// ADR-005 §2.1, §2.5–§2.8: the pieces the sign-in routes are built from, without a database.
import { describe, expect, it } from "vitest";
import { FakeEmailSender, consoleEmailSender, signInMessage } from "../../src/auth/email-sender.js";
import { fakeHumanCheck, turnstileHumanCheck } from "../../src/auth/human-check.js";
import {
  clientIp,
  keyedHash,
  newToken,
  normalizeEmail,
  tokenHash,
} from "../../src/auth/identity.js";

describe("normalizeEmail", () => {
  it("trims, lower-cases and keeps sub-addresses", () => {
    expect(normalizeEmail("  Ann+Beta@Example.COM ")).toBe("ann+beta@example.com");
  });
  it("refuses everything that is not one address", () => {
    for (const bad of [
      undefined,
      42,
      "",
      "a",
      "a@",
      "@b.com",
      "a@b@c.com",
      "a b@c.com",
      "a@b.com\nbcc: x@y.z",
      "a\u0000@b.com",
      "a‮@b.com",
      "a​@b.com",
      `${"a".repeat(250)}@b.com`,
    ])
      expect([bad, normalizeEmail(bad)]).toEqual([bad, null]);
  });
});

describe("tokens and keyed hashes", () => {
  it("a token is 43 base64url characters and hashes to hex SHA-256; anything else has no hash", () => {
    const t = newToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(t);
    expect(tokenHash(t)).toMatch(/^[0-9a-f]{64}$/);
    for (const bad of [
      undefined,
      1,
      "",
      "short",
      `${t}x`,
      `${t.slice(0, 42)}=`,
      `${t.slice(0, 42)}/`,
    ])
      expect(tokenHash(bad)).toBeNull();
  });
  it("the keyed hash depends on the key and on the purpose, and never contains the value", () => {
    const h = keyedHash("k".repeat(32), "ip", "203.0.113.7");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain("203.0.113.7");
    expect(keyedHash("j".repeat(32), "ip", "203.0.113.7")).not.toBe(h);
    expect(keyedHash("k".repeat(32), "email", "203.0.113.7")).not.toBe(h);
    expect(keyedHash("k".repeat(32), "ip", "203.0.113.7")).toBe(h);
  });
});

describe("clientIp behind trusted proxies", () => {
  it("0 hops: the socket address, the header is ignored", () => {
    expect(clientIp("6.6.6.6", "10.0.0.1", 0)).toBe("10.0.0.1");
    expect(clientIp("6.6.6.6", undefined, 0)).toBeNull();
  });
  it("n hops: n entries from the right; a spoofed entry on the left is never read", () => {
    expect(clientIp("6.6.6.6, 203.0.113.7", "10.0.0.1", 1)).toBe("203.0.113.7");
    expect(clientIp("6.6.6.6, 203.0.113.7, 10.1.1.1", "10.0.0.1", 2)).toBe("203.0.113.7");
    expect(clientIp("2001:DB8::1", "10.0.0.1", 1)).toBe("2001:db8::1");
  });
  it("a header shorter than the chain, or not an address, gives null (the caller refuses)", () => {
    expect(clientIp(undefined, "10.0.0.1", 1)).toBeNull();
    expect(clientIp("203.0.113.7", "10.0.0.1", 2)).toBeNull();
    expect(clientIp("evil<script>", "10.0.0.1", 1)).toBeNull();
    expect(clientIp("a,  , ", "10.0.0.1", 1)).toBeNull();
  });
});

// Independent review (opus) at 20d3535.
describe("review fixes: byte length, key length, canonical addresses", () => {
  it("the address limit is 254 bytes of UTF-8, as the database counts it", () => {
    expect(normalizeEmail(`${"é".repeat(127)}@example.com`)).toBeNull(); // 139 chars, 266 bytes
    expect(normalizeEmail(`${"é".repeat(100)}@example.com`)).not.toBeNull(); // 212 bytes
    expect(normalizeEmail(`${"a".repeat(242)}@example.com`)).not.toBeNull(); // exactly 254
    expect(normalizeEmail(`${"a".repeat(243)}@example.com`)).toBeNull();
  });
  it("a keyed hash refuses a key shorter than 32 bytes", () => {
    for (const key of ["", "short", "k".repeat(31)])
      expect(() => keyedHash(key, "ip", "203.0.113.7")).toThrow(RangeError);
  });
  it("one client address has one form: IPv4-mapped IPv6, case and zero runs are canonicalised", () => {
    expect(clientIp("::ffff:203.0.113.7", "x", 1)).toBe("203.0.113.7");
    expect(clientIp("::FFFF:203.0.113.7", "x", 1)).toBe("203.0.113.7");
    expect(clientIp(undefined, "::ffff:203.0.113.7", 0)).toBe("203.0.113.7");
    expect(clientIp("2001:0DB8:0000:0000:0000:0000:0000:0001", "x", 1)).toBe("2001:db8::1");
    expect(clientIp("2001:db8::1", "x", 1)).toBe("2001:db8::1");
  });
  it("what is not an IP address is refused: a port, hex words, colons only", () => {
    for (const bad of ["1.2.3.4:8080", "beef", "::::", "1.2.3", "999.1.1.1", "[::1]", "::1%eth0"])
      expect([bad, clientIp(bad, "x", 1)]).toEqual([bad, null]);
    expect(clientIp(undefined, "not-an-ip", 0)).toBeNull();
  });
});

// ADR-005 §7.3 (review of #266 by C6): one address, however its accents were typed.
describe("normalizeEmail applies NFC", () => {
  it("composed and decomposed forms of one address are one normalised address", () => {
    const composed = "jos\u00e9@example.com";
    const decomposed = "jose\u0301@example.com";
    expect(composed).not.toBe(decomposed);
    expect(normalizeEmail(decomposed)).toBe(composed);
    expect(normalizeEmail(composed)).toBe(composed);
    expect(normalizeEmail("JOSE\u0301@Example.COM")).toBe(composed);
  });
  it("lower-casing cannot undo the normalisation: the result is NFC and idempotent", () => {
    // "J" + caron lower-cases to "j" + caron, which composes to U+01F0; so do these others.
    const pairs: [string, string][] = [
      ["J\u030c@x.io", "\u01f0@x.io"],
      ["H\u0331@x.io", "\u1e96@x.io"],
      ["T\u0308@x.io", "\u1e97@x.io"],
    ];
    for (const [typed, composed] of pairs) {
      expect(normalizeEmail(typed)).toBe(composed);
      expect(normalizeEmail(composed)).toBe(composed);
    }
    for (const x of [
      "J\u030c@x.io",
      "\u0130stanbul@x.io",
      "STRA\u1e9eE@x.io",
      "\u03aa\u0301@x.io",
    ]) {
      const once = normalizeEmail(x);
      expect(once).not.toBeNull();
      expect(normalizeEmail(once)).toBe(once);
      expect(once?.normalize("NFC")).toBe(once);
    }
  });

  it("the byte limit is counted after NFC", () => {
    // 127 decomposed letters are 381 bytes before NFC and 254 after: 266 with the domain, refused.
    expect(normalizeEmail(`${"e\u0301".repeat(127)}@example.com`)).toBeNull();
    // 100 of them are 212 bytes after NFC: accepted, although 312 bytes as typed.
    expect(normalizeEmail(`${"e\u0301".repeat(100)}@example.com`)).toBe(
      `${"\u00e9".repeat(100)}@example.com`,
    );
  });
});

describe("e-mail", () => {
  it("the sign-in message carries the token only in the URL fragment and says nothing about the account", () => {
    const m = signInMessage("a@example.com", "https://app.example.com", "TOKEN");
    expect(m.text).toContain("https://app.example.com/auth/callback#token=TOKEN");
    expect(m.text).not.toMatch(/\?token=|welcome|new account|already/i);
    expect(m.subject).not.toContain("TOKEN");
  });
  it("the fake keeps messages and can fail like a provider", async () => {
    const fake = new FakeEmailSender();
    await fake.send({ to: "a@example.com", subject: "s", text: "t" });
    expect(fake.sent).toHaveLength(1);
    fake.failing = true;
    await expect(fake.send({ to: "a@example.com", subject: "s", text: "t" })).rejects.toThrow();
    expect(fake.sent).toHaveLength(1);
  });
  it("the console sender prints through the given function", async () => {
    const lines: string[] = [];
    await consoleEmailSender((l) => lines.push(l)).send({ to: "a@b.c", subject: "s", text: "t" });
    expect(lines.join()).toContain("a@b.c");
  });
});

describe("human check (Turnstile), fail closed", () => {
  const SECRET = "ts-secret-canary";
  type Call = { url: string; body: string };
  const check = (answer: () => Promise<Response> | Response, calls: Call[] = []) =>
    turnstileHumanCheck({
      secret: SECRET,
      hostname: "app.example.com",
      timeoutMs: 50,
      fetch: ((url: string, init: RequestInit) => {
        calls.push({ url, body: (init.body as URLSearchParams).toString() });
        return Promise.resolve(answer());
      }) as unknown as typeof fetch,
    });
  const json = (b: unknown, status = 200) => Response.json(b, { status });
  const good = { success: true, hostname: "app.example.com", action: "magic_link" };

  it("accepts only success with the expected hostname and action; sends secret, token and IP", async () => {
    const calls: Call[] = [];
    expect(await check(() => json(good), calls).verify("tok", "203.0.113.7")).toBe(true);
    expect(calls[0]?.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const sent = new URLSearchParams(calls[0]?.body);
    expect([sent.get("secret"), sent.get("response"), sent.get("remoteip")]).toEqual([
      SECRET,
      "tok",
      "203.0.113.7",
    ]);
  });

  it("expects the action the caller names (ADR-011 §2.6: oauth_start), else magic_link", async () => {
    const oauth = { ...good, action: "oauth_start" };
    expect(await check(() => json(oauth)).verify("tok", "203.0.113.7", "oauth_start")).toBe(true);
    // A token solved for one action is refused for the other.
    expect(await check(() => json(oauth)).verify("tok", "203.0.113.7")).toBe(false);
    expect(await check(() => json(good)).verify("tok", "203.0.113.7", "oauth_start")).toBe(false);
    expect(await check(() => json(good)).verify("tok", "203.0.113.7", "magic_link")).toBe(true);
  });

  it("refuses every other answer", async () => {
    const answers: (() => Promise<Response> | Response)[] = [
      () => json({ ...good, success: false }),
      () => json({ ...good, success: "true" }),
      () => json({ ...good, hostname: "evil.example.com" }),
      () => json({ ...good, action: "login" }),
      () => json({ success: true }),
      () => json(good, 500),
      () => json(null),
      () => new Response("<html>", { status: 200 }),
      () => Promise.reject(new Error(`network ${SECRET}`)),
    ];
    for (const a of answers) expect(await check(a).verify("tok", "203.0.113.7")).toBe(false);
  });

  it("refuses on timeout, and never sends an empty or oversized token", async () => {
    const hanging = turnstileHumanCheck({
      secret: SECRET,
      hostname: "app.example.com",
      timeoutMs: 30,
      fetch: ((_u: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        })) as unknown as typeof fetch,
    });
    expect(await hanging.verify("tok", "203.0.113.7")).toBe(false);
    const calls: Call[] = [];
    const c = check(() => json(good), calls);
    expect(await c.verify("", "203.0.113.7")).toBe(false);
    expect(await c.verify("x".repeat(2049), "203.0.113.7")).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("the fake accepts exactly its token", async () => {
    expect(await fakeHumanCheck().verify("fake-human-token", "ip")).toBe(true);
    expect(await fakeHumanCheck().verify("other", "ip")).toBe(false);
  });
});

// ADR-032 §3.6 (C10, independent tester; verification-receipt-verify.test.ts holds the shared
// vectors). Here the signing key is the test's own, so the test chooses every byte that is signed:
// a payload that is wrong in one way is still signed correctly, and the verifier must refuse it for
// that way alone. What is tried: a seeded fuzz of the payload against an oracle written from the
// ADR's table (not from the verifier's code); every envelope trick (header, base64url, segments,
// byte order mark, size); every single changed byte of a signed receipt; each kind of receipt
// against the other's entry point; the caller's id in look-alike forms; and a key's status.
// Whatever is wrong, the answer is one result, never an exception, and a payload is returned only
// for `valid` and `valid_key_retired`.
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyReceipt, verifyVerificationReceipt } from "../src/index.js";

const ISSUER = "https://api.levyrail.com";
const KID = "lr-202612-0a1b2c3d";
const ID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b01";
const TYP = "levyrail-verification+jws";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const x = (publicKey.export({ format: "jwk" }) as { x: string }).x;
const jwksOf = (over: Record<string, unknown> = {}, issuer: unknown = ISSUER) => ({
  issuer,
  keys: [
    {
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid: KID,
      x,
      status: "active",
      created_at: "2026-12-01T00:00:00.000Z",
      activated_at: "2026-12-02T00:00:00.000Z",
      retired_at: null,
      revoked_at: null,
      untrusted_from: null,
      ...over,
    },
  ],
});
const JWKS = jwksOf();

// RFC 8785 for what a receipt holds (strings, null, booleans, numbers, arrays, objects)
const jcs = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`)
    .join(",")}}`;
};
const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64url");
const HEADER = { alg: "EdDSA", kid: KID, typ: TYP };
/** A compact JWS over exactly these two byte strings, signed with the test key. */
const signRaw = (header: string | Uint8Array, payload: string | Uint8Array, key: KeyObject = privateKey) => {
  const h = b64(header);
  const p = b64(payload);
  return `${h}.${p}.${b64(sign(null, Buffer.from(`${h}.${p}`), key))}`;
}; // prettier-ignore
const signed = (payload: unknown, header: unknown = HEADER) => signRaw(jcs(header), jcs(payload));

const T = (s: number) => `2026-12-24T12:00:${String(s).padStart(2, "0")}.120Z`;
const BASE = {
  iss: ISSUER,
  schema: "levyrail.verification_receipt.v1",
  verification_id: ID,
  type: "notion.create_page",
  provider: "notion",
  object_sha256: "5e3f9f6f0c1d2b3a4958677685a4b3c2d1e0f9e8d7c6b5a4938271605f4e3d2c",
  since: "2026-12-24T12:00:00.000Z",
  since_by: "caller",
  expected_sha256: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  verdict: "VERIFIED",
  code: null,
  checks: [
    { check: "page_found", result: "pass", checked_at: T(1) },
    { check: "title", result: "pass", checked_at: T(2) },
    { check: "title_again", result: "unknown", checked_at: T(3) },
  ],
  matched_by: "reported",
  failed: null,
  external_sha256: null,
  duplicate_of: null,
  rechecks_of: null,
  tier: "lite",
} as const;
const ids = { expectedVerificationId: ID };
const verify = (jws: string, ...rest: [jwks?: unknown, o?: Record<string, unknown>]) =>
  verifyVerificationReceipt(
    jws,
    rest.length > 0 ? rest[0] : JWKS,
    (rest[1] ?? ids) as { expectedVerificationId: string },
  );

// ---- the oracle: ADR-032 §3.6's table and ADR-018 §2's rules, written as predicates ----
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, re: RegExp) => typeof v === "string" && re.test(v);
const UUIDRE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASHRE = /^[0-9a-f]{64}$/;
const instant = (v: unknown) => {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/.exec(v);
  if (m === null) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number]; // prettier-ignore
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && h < 24 && mi < 60 && s < 60; // prettier-ignore
};
const KEYS = Object.keys(BASE).sort();
const VERDICTS = ["VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"];
const oracle = (p: unknown): boolean => {
  if (!isObj(p)) return false;
  if (JSON.stringify(Object.keys(p).sort()) !== JSON.stringify(KEYS)) return false;
  if (p["schema"] !== BASE.schema || p["iss"] !== ISSUER || p["verification_id"] !== ID)
    return false;
  if (!str(p["type"], /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$/)) return false;
  if (!str(p["provider"], /^[a-z][a-z0-9_]{0,31}$/)) return false;
  if (!str(p["object_sha256"], HASHRE) || !str(p["expected_sha256"], HASHRE)) return false;
  if (!instant(p["since"]) || p["since_by"] !== "caller") return false;
  if (!VERDICTS.includes(p["verdict"] as string)) return false;
  const verified = p["verdict"] === "VERIFIED";
  if (verified ? p["code"] !== null : !str(p["code"], /^[a-z][a-z0-9_]{0,63}$/)) return false;
  const checks = p["checks"];
  if (!Array.isArray(checks)) return false;
  let last = "";
  for (const c of checks as unknown[]) {
    if (!isObj(c) || Object.keys(c).sort().join() !== "check,checked_at,result") return false;
    if (!str(c["check"], /^[a-z][a-z0-9_]{0,63}$/) || !instant(c["checked_at"])) return false;
    if (!["pass", "fail", "unknown"].includes(c["result"] as string)) return false;
    const at = `${c["checked_at"] as string}|${c["check"] as string}|${c["result"] as string}`;
    if (at < last) return false; // ADR-018 §2: ordered by checked_at, then check, then result
    last = at;
  }
  if (p["matched_by"] === null ? verified : !["reported", "search"].includes(p["matched_by"] as string)) return false; // prettier-ignore
  if (p["failed"] !== null && !str(p["failed"], /^[a-z][a-z0-9_]{0,63}$/)) return false;
  if (p["external_sha256"] !== null && !str(p["external_sha256"], HASHRE)) return false;
  for (const k of ["duplicate_of", "rechecks_of"])
    if (p[k] !== null && !str(p[k], UUIDRE)) return false;
  return p["tier"] === "lite" || p["tier"] === "full";
};

// ---- a seeded fuzz of the payload ----
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const FORBIDDEN = ["tenant_id", "org_id", "client_id", "agent_id", "key_id", "site_id", "wallet_id", "user_id", "policy", "approval", "execution", "cost", "signed_at", "created_at", "action_id", "payload", "title", "expected", "object_id", "external"]; // prettier-ignore
const ODD: unknown[] = [1, 0, -1, 1.5, true, false, [], {}, [1], { a: 1 }, "", " ", "x", "X", "é", "\u0000", "a".repeat(300), "\n", null]; // prettier-ignore
const HASH_ODD = ["A".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`, `sha256:${"a".repeat(57)}`, `${"a".repeat(64)}\n`, ` ${"a".repeat(63)}`, "0".repeat(64), "f".repeat(64)]; // prettier-ignore
const UUID_ODD = [ID.toUpperCase(), ID.replace(/-/g, ""), `{${ID}}`, `${ID}0`, ID.slice(1), "0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12), "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b02", `urn:uuid:${ID}`]; // prettier-ignore
const TIME_ODD = ["2026-12-24T12:00:00Z", "2026-12-24T12:00:00.0000Z", "2026-12-24T12:00:00.00Z", "2026-12-24T12:00:00.000+00:00", "2026-12-24 12:00:00.000Z", "2026-13-24T12:00:00.000Z", "2026-02-30T12:00:00.000Z", "2026-12-24T24:00:00.000Z", "2026-12-24T12:60:00.000Z", "2026-12-24T12:00:00.000z", "2026-12-24t12:00:00.000Z", "2026-12-24", "1", "2026-12-24T12:00:00.000Z ", "2027-01-01T00:00:00.000Z", "2026-02-28T23:59:59.999Z"]; // prettier-ignore
const WORD_ODD = ["Title", "a b", "a-b", "_a", "1a", "a".repeat(64), "a".repeat(65), "page_found", "z", "unknown", "title"]; // prettier-ignore
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const FIELD_ODD: Record<string, readonly unknown[]> = {
  verification_id: UUID_ODD,
  duplicate_of: UUID_ODD,
  rechecks_of: UUID_ODD,
  object_sha256: HASH_ODD,
  expected_sha256: HASH_ODD,
  external_sha256: HASH_ODD,
  since: TIME_ODD,
  verdict: [...VERDICTS, "verified", "Verified", "OK", "FAILED", "UNKNOWN", ""],
  code: WORD_ODD,
  failed: WORD_ODD,
  type: ["notion.create_page", "notion", ".x", "Notion.create_page", "a.b.c", "notion.create-page", "x".repeat(33) + ".a", "wordpress.publish_post"], // prettier-ignore
  provider: ["notion", "Notion", "", "a b", "x".repeat(32), "x".repeat(33), "wordpress", "1x"],
  tier: ["lite", "full", "Lite", "pro", "", "LITE"],
  matched_by: ["reported", "search", "Reported", "guess", ""],
  since_by: ["caller", "Caller", "server", "api", ""],
  schema: ["levyrail.verification_receipt.v1", "levyrail.verification_receipt.v2", "levyrail.signed_receipt.v1", "levyrail.signed_receipt.v2", ""], // prettier-ignore
  iss: [],
};
const mutate = (r: () => number): Record<string, unknown> => {
  const p = clone(BASE) as unknown as Record<string, unknown>;
  const keys = Object.keys(BASE);
  for (let n = 1 + Math.floor(r() * 3); n > 0; n -= 1) {
    const k = pick(r, keys);
    const op = r();
    if (op < 0.12) Reflect.deleteProperty(p, k);
    else if (op < 0.22)
      p[pick(r, [...FORBIDDEN, "extra", "__proto__x", "ISS", "Iss", " iss"])] = pick(r, ODD); // prettier-ignore
    else if (op < 0.5) p[k] = pick(r, ODD);
    else if (op < 0.8) {
      const pool = FIELD_ODD[k];
      p[k] = pool !== undefined && pool.length > 0 ? pick(r, pool) : pick(r, ODD);
    } else if (k === "checks") {
      const cs = p["checks"];
      const c: unknown = Array.isArray(cs) && cs.length > 0 ? pick(r, cs as unknown[]) : undefined;
      const o = r();
      if (!isObj(c) || o < 0.15)
        p["checks"] = pick(r, [[], {}, "x", null, [null], [1], [[]], [{}], [...clone(BASE.checks)].reverse()]); // prettier-ignore
      else if (o < 0.3) Reflect.deleteProperty(c, pick(r, ["check", "result", "checked_at"]));
      else if (o < 0.45) c[pick(r, ["evidence", "title", "id", "code"])] = pick(r, ODD);
      else if (o < 0.6) c[pick(r, ["check", "result", "checked_at"])] = pick(r, ODD);
      else if (o < 0.75) c["checked_at"] = pick(r, TIME_ODD);
      else c["result"] = pick(r, ["pass", "fail", "unknown", "Pass", "ok", "error", ""]);
    } else p[k] = pick(r, ODD);
  }
  return p;
};

describe("the verification receipt's payload under a seeded fuzz (the key is the test's own)", () => {
  it("the unchanged payload is valid, and the oracle agrees", async () => {
    expect(oracle(BASE)).toBe(true);
    const v = await verify(signed(BASE));
    expect(v.result).toBe("valid");
    expect(v.payload).toEqual(BASE);
  });

  it("20,000 mutated payloads, each signed correctly: valid exactly when the table says so, else malformed, and never a payload", async () => {
    const r = rng(0x5eed2412);
    let valid = 0;
    const wrong: string[] = [];
    for (let i = 0; i < 20_000 && wrong.length < 5; i += 1) {
      const p = mutate(r);
      const want = oracle(p);
      let v;
      try {
        v = await verify(signed(p));
      } catch (e) {
        wrong.push(`threw ${String(e)} on ${jcs(p)}`);
        continue;
      }
      if (want) valid += 1;
      if (v.result !== (want ? "valid" : "malformed") || (!want && v.payload !== undefined))
        wrong.push(`${v.result} but the table says ${want ? "valid" : "malformed"}: ${jcs(p)}`);
    }
    expect(wrong).toEqual([]);
    expect(valid).toBeGreaterThan(200); // the fuzz reaches valid payloads too, not only refusals
  }, 120_000);

  it("a payload with a tenant, client, agent, key, site or wallet id, or policy, approval, execution, cost or a signing time, is malformed whatever its value", async () => {
    for (const k of FORBIDDEN)
      for (const v of ["", "x", ID, null, 1])
        expect((await verify(signed({ ...BASE, [k]: v }))).result, `${k}=${String(v)}`).toBe("malformed"); // prettier-ignore
  });

  it("each of the five verdicts with its own code is valid and is returned as signed", async () => {
    for (const verdict of VERDICTS) {
      const p = { ...BASE, verdict, code: verdict === "VERIFIED" ? null : "title", matched_by: verdict === "VERIFIED" ? "search" : null, failed: verdict === "MISMATCH" ? "title" : null }; // prettier-ignore
      expect(oracle(p), verdict).toBe(true);
      const v = await verify(signed(p));
      expect([v.result, v.payload], verdict).toEqual(["valid", p]);
    }
  });
});

describe("the envelope: every trick is one refusal, never a thrown error, never a payload", () => {
  const body = jcs(BASE);
  const headerOf = (h: Record<string, unknown>) => jcs(h);
  const refused = ["malformed", "invalid_signature", "unknown_kid"];
  const check = async (name: string, jws: string) => {
    const v = await verify(jws);
    expect(refused, name).toContain(v.result);
    expect(v.payload, name).toBeUndefined();
    expect(v.untrusted_payload, name).toBeUndefined();
  };

  it("a header that is not exactly {alg, kid, typ}", async () => {
    const variants: [string, Record<string, unknown>][] = [
      ["alg none", { ...HEADER, alg: "none" }],
      ["alg HS256", { ...HEADER, alg: "HS256" }],
      ["alg ES256", { ...HEADER, alg: "ES256" }],
      ["alg lower-case", { ...HEADER, alg: "eddsa" }],
      ["no alg", { kid: KID, typ: TYP }],
      ["no typ", { alg: "EdDSA", kid: KID }],
      ["no kid", { alg: "EdDSA", typ: TYP }],
      ["typ of an action receipt", { ...HEADER, typ: "levyrail-receipt+jws" }],
      ["typ upper-case", { ...HEADER, typ: TYP.toUpperCase() }],
      ["typ JWT", { ...HEADER, typ: "JWT" }],
      ["typ with a trailing space", { ...HEADER, typ: `${TYP} ` }],
      ["typ empty", { ...HEADER, typ: "" }],
      ["crit", { ...HEADER, crit: ["b64"], b64: false }],
      ["jku", { ...HEADER, jku: "https://evil.example/jwks.json" }],
      ["jwk", { ...HEADER, jwk: { kty: "OKP", crv: "Ed25519", x } }],
      ["x5u", { ...HEADER, x5u: "https://evil.example/c.pem" }],
      ["cty", { ...HEADER, cty: "JWT" }],
      ["kid as a number", { ...HEADER, kid: 1 }],
      ["kid as an array", { ...HEADER, kid: [KID] }],
      ["kid upper-case", { ...HEADER, kid: KID.toUpperCase() }],
      ["kid with a path", { ...HEADER, kid: `../${KID}` }],
      ["kid of another key", { ...HEADER, kid: "lr-202612-ffffffff" }],
    ];
    for (const [name, h] of variants) await check(name, signRaw(headerOf(h), body));
  });

  it("a header or payload that is not the one canonical text: spaces, key order, a byte order mark, a duplicate key, non-ASCII", async () => {
    const h = jcs(HEADER);
    const pretty = JSON.stringify(BASE, null, 2);
    const swapped = `{"typ":"${TYP}","kid":"${KID}","alg":"EdDSA"}`;
    const dup = body.replace('"verdict":"VERIFIED"', '"verdict":"MISMATCH","verdict":"VERIFIED"');
    const cases: [string, string | Uint8Array, string | Uint8Array][] = [
      ["header with a space", `{"alg": "EdDSA","kid":"${KID}","typ":"${TYP}"}`, body],
      ["header key order", swapped, body],
      ["header with a BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(h)]), body],
      ["payload pretty-printed", h, pretty],
      ["payload keys unsorted", h, JSON.stringify(BASE)],
      [
        "payload with a BOM",
        h,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]),
      ],
      ["payload with a duplicate key", h, dup],
      ["payload with a trailing newline", h, `${body}\n`],
      [
        "payload with an escaped slash",
        h,
        body.replace("notion.create_page", "notion\\u002ecreate_page"),
      ],
      [
        "payload with a non-ASCII title",
        h,
        body.replace('"provider":"notion"', '"provider":"notion\u00e9"'),
      ],
      ["payload as invalid UTF-8", h, Buffer.from([0x7b, 0xff, 0x7d])],
      ["payload that is not JSON", h, "not json"],
      ["payload that is an array", h, "[]"],
      ["payload that is null", h, "null"],
      ["an empty payload", h, ""],
    ];
    for (const [name, header, payload] of cases) await check(name, signRaw(header, payload));
  });

  it("the compact form: segments, padding, the wrong alphabet, white space, size", async () => {
    const good = signed(BASE);
    const [h = "", p = "", s = ""] = good.split(".");
    const forms: [string, string][] = [
      ["no signature", `${h}.${p}`],
      ["four parts", `${good}.x`],
      ["an empty signature", `${h}.${p}.`],
      ["an empty payload part", `${h}..${s}`],
      ["a trailing dot", `${good}.`],
      ["a leading dot", `.${good}`],
      ["padding on the signature", `${h}.${p}.${s}==`],
      ["standard base64 in the payload", `${h}.${Buffer.from(body).toString("base64")}.${s}`],
      ["a new line inside", `${h}.${p.slice(0, 10)}\n${p.slice(10)}.${s}`],
      ["a space before", ` ${good}`],
      ["a space after", `${good} `],
      ["a signature of 63 bytes", `${h}.${p}.${b64(Buffer.alloc(63, 1))}`],
      ["a signature of 65 bytes", `${h}.${p}.${b64(Buffer.alloc(65, 1))}`],
      ["a signature of zeros", `${h}.${p}.${b64(Buffer.alloc(64))}`],
      ["the maximum plus one", "a".repeat(22030)],
      ["only dots", ".."],
      ["empty", ""],
    ];
    for (const [name, jws] of forms) await check(name, jws);
    for (const v of [null, undefined, 1, {}, [], true, Symbol.for("x")])
      expect((await verify(v as never)).result).toBe("malformed");
  });

  it("a payload over 16 KiB, however well it is signed, is malformed", async () => {
    const big = { ...BASE, checks: Array.from({ length: 400 }, (_, i) => ({ check: `c${String(1000 + i)}`, result: "pass", checked_at: T(5) })) }; // prettier-ignore
    expect(jcs(big).length).toBeGreaterThan(16 * 1024);
    await check("a long checks list", signed(big));
  });

  it("the size limit is exact: a payload of 16,384 bytes verifies and one of 16,385 does not, and the longest JWS is the longest answer", async () => {
    /** A payload of exactly `size` canonical bytes: many checks in order, the last name padded. */
    const sized = (size: number) => {
      const checks: { check: string; result: string; checked_at: string }[] = [];
      const make = (last: string) => ({ ...BASE, checks: [...checks, { check: last, result: "pass", checked_at: T(5) }] }); // prettier-ignore
      for (let i = 0; jcs(make("zz")).length < size - 70; i += 1)
        checks.push({ check: `c${String(1000 + i)}`, result: "pass", checked_at: T(5) });
      for (let pad = 0; pad < 64; pad += 1) {
        const p = make(`zz${"z".repeat(pad)}`);
        if (jcs(p).length === size) return p;
      }
      throw new Error(`could not build a payload of ${String(size)} bytes`);
    };
    const exact = sized(16_384);
    expect(jcs(exact)).toHaveLength(16_384);
    expect(oracle(exact)).toBe(true);
    const ok = await verify(signed(exact));
    expect(ok.result).toBe("valid");
    const over = sized(16_385);
    expect(jcs(over)).toHaveLength(16_385);
    const refused = await verify(signed(over));
    expect([refused.result, refused.payload]).toEqual(["malformed", undefined]);
    // the whole JWS: one more character than the longest an exact payload makes is refused too
    const jws = signed(exact);
    expect((await verify(`${jws}A`)).result).toBe("malformed");
  });

  it("any one changed byte of a good receipt, anywhere, is never valid", async () => {
    const good = signed(BASE);
    const bytes = Buffer.from(good);
    let flipped = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      if (bytes[i] === 0x2e) continue; // the dots are the segments: removing one is the segment cases
      const copy = Buffer.from(bytes);
      copy[i] = copy[i] === 0x41 ? 0x42 : 0x41;
      if (copy.toString() === good) continue;
      const v = await verify(copy.toString());
      expect(v.result, `byte ${String(i)}`).not.toBe("valid");
      expect(v.payload, `byte ${String(i)}`).toBeUndefined();
      flipped += 1;
    }
    expect(flipped).toBeGreaterThan(900);
  }, 120_000);

  it("a signature from another key under the right kid is invalid_signature, and from the right key over other bytes too", async () => {
    const other = generateKeyPairSync("ed25519").privateKey;
    expect((await verify(signRaw(jcs(HEADER), body, other))).result).toBe("invalid_signature");
    const [h = "", , s = ""] = signed(BASE).split(".");
    expect((await verify(`${h}.${b64(jcs({ ...BASE, verdict: "MISMATCH", code: "title" }))}.${s}`)).result).toBe("invalid_signature"); // prettier-ignore
  });
});

describe("the two kinds of receipt never cross", () => {
  const action = JSON.parse(
    readFileSync(new URL("../../../tests/contract/fixtures/signed-receipts/jws.json", import.meta.url), "utf8"),
  ) as {
    jwks: Record<string, unknown>;
    cases: { name: string; jws: string; jwks: string; expected_issuer: string; expected: { result: string } }[];
  }; // prettier-ignore
  it("every action-receipt vector, valid or not, is malformed or unknown to the verification entry point", async () => {
    expect(action.cases.length).toBeGreaterThan(20);
    for (const c of action.cases) {
      const v = await verifyVerificationReceipt(c.jws, action.jwks[c.jwks], { expectedIssuer: c.expected_issuer, expectedVerificationId: ID }); // prettier-ignore
      expect(["valid", "valid_key_retired"], c.name).not.toContain(v.result);
      expect(v.payload, c.name).toBeUndefined();
    }
  });
  it("a verification receipt is malformed for the action entry point, whatever its key", async () => {
    expect((await verifyReceipt(signed(BASE), JWKS)).result).toBe("malformed");
    expect((await verifyReceipt(signed({ ...BASE, schema: "levyrail.signed_receipt.v1" }), JWKS)).result).toBe("malformed"); // prettier-ignore
  });
  it("an action receipt's header over this payload, and this header over an action receipt's payload, are malformed", async () => {
    const a = signRaw(jcs({ ...HEADER, typ: "levyrail-receipt+jws" }), jcs(BASE));
    expect((await verify(a)).result).toBe("malformed");
    const b = signRaw(
      jcs(HEADER),
      jcs({ ...BASE, schema: "levyrail.signed_receipt.v2", action_id: ID }),
    );
    expect((await verify(b)).result).toBe("malformed");
  });
});

describe("the caller's verification id", () => {
  it("only the exact id is accepted: look-alikes, another valid id and the empty string are malformed", async () => {
    const good = signed(BASE);
    expect((await verify(good, JWKS, { expectedVerificationId: ID })).result).toBe("valid");
    for (const other of [
      ID.toUpperCase(),
      ` ${ID}`,
      `${ID} `,
      `${ID}\n`,
      ID.slice(0, 35),
      `${ID}0`,
      "",
      "0".repeat(36),
      "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b02",
      ID.replace(/-/g, ""),
    ])
      // prettier-ignore
      expect((await verify(good, JWKS, { expectedVerificationId: other })).result, other).toBe("malformed");
  });
  it("a missing or non-string id is a refusal to run (a TypeError), never an answer", async () => {
    for (const o of [
      {},
      { expectedVerificationId: 1 },
      { expectedVerificationId: null },
      { expectedVerificationId: [ID] },
      { expectedVerificationId: { toString: () => ID } },
    ])
      // prettier-ignore
      await expect(verify(signed(BASE), JWKS, o)).rejects.toThrow(TypeError);
  });
  it("a receipt of another verification of the same org is never shown for this one", async () => {
    const other = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b02";
    const v = await verifyVerificationReceipt(
      signed({ ...BASE, verification_id: other }),
      JWKS,
      ids,
    );
    expect([v.result, v.payload, v.untrusted_payload]).toEqual(["malformed", undefined, undefined]);
  });
});

describe("a key's status and the issuer", () => {
  it("retired: valid_key_retired with the payload; revoked or unknown status: key_revoked with only an untrusted payload", async () => {
    const jws = signed(BASE);
    const retired = await verify(
      jws,
      jwksOf({ status: "retired", retired_at: "2026-12-20T00:00:00.000Z" }),
    );
    expect([retired.result, retired.payload?.verification_id]).toEqual(["valid_key_retired", ID]);
    for (const over of [
      { status: "revoked", revoked_at: "2026-12-21T00:00:00.000Z" },
      { status: "active", revoked_at: "2026-12-21T00:00:00.000Z" },
      { status: "banana" },
      { status: undefined },
      { status: null },
    ]) {
      // prettier-ignore
      const v = await verify(jws, jwksOf(over));
      expect(v.result, JSON.stringify(over)).toBe("key_revoked");
      expect(v.payload, JSON.stringify(over)).toBeUndefined();
      expect(v.untrusted_payload?.verification_id).toBe(ID);
    }
  });
  it("the issuer must be the expected one in the payload and in the key list: otherwise wrong_issuer with no trusted payload", async () => {
    const jws = signed(BASE);
    for (const issuer of [
      "https://api.example.com",
      `${ISSUER}/`,
      ISSUER.toUpperCase(),
      "",
      null,
      1,
      undefined,
    ]) {
      const v = await verify(jws, { ...jwksOf(), issuer });
      expect(v.result, String(issuer)).toBe("wrong_issuer");
      expect(v.payload, String(issuer)).toBeUndefined();
    }
    const v = await verify(signed({ ...BASE, iss: "https://api.example.com" }));
    expect([v.result, v.payload]).toEqual(["wrong_issuer", undefined]);
    const own = await verifyVerificationReceipt(signed({ ...BASE, iss: "https://api.example.com" }), jwksOf({}, "https://api.example.com"), { expectedIssuer: "https://api.example.com", ...ids }); // prettier-ignore
    expect(own.result).toBe("valid");
  });
  it("a key list that is not a list of one usable key never verifies: duplicates, other shapes, other curves", async () => {
    const jws = signed(BASE);
    const k = jwksOf().keys[0];
    const lists: unknown[] = [null, undefined, {}, { issuer: ISSUER }, { issuer: ISSUER, keys: null }, { issuer: ISSUER, keys: {} }, { issuer: ISSUER, keys: [] }, { issuer: ISSUER, keys: [k, k] }, jwksOf({ kty: "RSA" }), jwksOf({ crv: "Ed448" }), jwksOf({ alg: "ES256" }), jwksOf({ x: x.slice(1) }), jwksOf({ x: `${x}A` }), jwksOf({ x: 1 })]; // prettier-ignore
    for (const l of lists) {
      const v = await verify(jws, l);
      expect(
        ["unknown_kid", "wrong_issuer", "malformed"],
        `${String(lists.indexOf(l))} ${JSON.stringify(l)}`,
      ).toContain(v.result);
      expect(v.payload).toBeUndefined();
    }
  });
});

// ADR-007 §2.3 (format, keys, rotation, wrong token) and docs/lev-012/spec.md §7. Two tenants.
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  type TokenBinding,
  TokenKeyError,
  loadTokenKeys,
  mintExecutionToken,
  parseExecutionToken,
  verifyExecutionToken,
} from "../src/index.js";

const SECRET_1 = Buffer.alloc(32, 1).toString("base64url");
const SECRET_2 = Buffer.alloc(40, 2).toString("base64url");
const keys = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${SECRET_1},k2=${SECRET_2}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k2",
});
const onlyOld = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${SECRET_1}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});

const ID = (n: number) => `0193a000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const hash = (c: string) => c.repeat(64);
const A: TokenBinding = {
  tokenId: ID(1),
  actionId: ID(2),
  orgId: ID(0xa),
  snapshotHash: hash("a"),
  reservationId: ID(3),
  expiresAtSeconds: 1_800_000_000,
};
const B: TokenBinding = {
  ...A,
  tokenId: ID(11),
  actionId: ID(12),
  orgId: ID(0xb),
  reservationId: ID(13),
};

describe("minting", () => {
  it("makes lrx1.<kid>.<token_id>.<expires>.<mac> with the active key", () => {
    const m = mintExecutionToken(keys, A);
    const [v, kid, id, exp, mac] = m.token.split(".");
    expect([v, kid, id, exp]).toEqual(["lrx1", "k2", A.tokenId, "1800000000"]);
    expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/); // HMAC-SHA-256, base64url, no padding
    expect(m.kid).toBe("k2");
  });

  it("stores only sha256(token), as hex", () => {
    const m = mintExecutionToken(keys, A);
    expect(m.tokenHash).toBe(createHash("sha256").update(m.token).digest("hex"));
    expect(m.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic: a replay recomputes the same token from the stored row", () => {
    expect(mintExecutionToken(keys, A)).toEqual(mintExecutionToken(keys, A));
  });

  it("differs for every bound field, and for the tenant (two tenants)", () => {
    const base = mintExecutionToken(keys, A).token;
    const changed: Partial<TokenBinding>[] = [
      { tokenId: ID(9) },
      { actionId: ID(9) },
      { orgId: ID(9) },
      { snapshotHash: hash("b") },
      { reservationId: ID(9) },
      { expiresAtSeconds: A.expiresAtSeconds + 1 },
    ];
    for (const c of changed) expect(mintExecutionToken(keys, { ...A, ...c }).token).not.toBe(base);
    expect(mintExecutionToken(keys, B).token).not.toBe(base);
  });

  it("refuses an expiry that is not whole seconds, or is not a safe positive integer", () => {
    for (const bad of [1.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(() => mintExecutionToken(keys, { ...A, expiresAtSeconds: bad })).toThrow(TypeError);
    }
  });

  it("refuses a malformed bound value instead of signing it", () => {
    for (const c of [
      { tokenId: "x" },
      { actionId: `${A.actionId}|` },
      { snapshotHash: "A".repeat(64) },
      { orgId: "" },
    ]) {
      expect(() => mintExecutionToken(keys, { ...A, ...c })).toThrow(TypeError);
    }
  });
});

describe("parsing", () => {
  it("reads what the token says about itself, nothing it has not proved", () => {
    const { token } = mintExecutionToken(keys, A);
    expect(parseExecutionToken(token)).toEqual({
      kid: "k2",
      tokenId: A.tokenId,
      expiresAtSeconds: 1_800_000_000,
    });
  });

  it("answers null for anything malformed and never throws", () => {
    const good = mintExecutionToken(keys, A).token;
    const parts = good.split(".");
    const junk: unknown[] = [
      "",
      "x",
      "lrx1",
      `${good}.extra`,
      parts.slice(0, 4).join("."),
      ["lrx2", ...parts.slice(1)].join("."),
      [parts[0], "", ...parts.slice(2)].join("."),
      [parts[0], parts[1], "not-a-uuid", ...parts.slice(3)].join("."),
      [parts[0], parts[1], parts[2], "12.5", parts[4]].join("."),
      [parts[0], parts[1], parts[2], "-1", parts[4]].join("."),
      [parts[0], parts[1], parts[2], "1e9", parts[4]].join("."),
      [parts[0], parts[1], parts[2], "0900", parts[4]].join("."),
      [parts[0], parts[1], parts[2], parts[3], "short"].join("."),
      `${good}\n`,
      ` ${good}`,
      good.toUpperCase(),
      good + "a".repeat(10_000),
      null,
      undefined,
      42,
      {},
      ["a"],
    ];
    for (const j of junk) expect(parseExecutionToken(j as string)).toBeNull();
  });
});

describe("verifying (a wrong token is wrong for every reason, with one answer)", () => {
  const { token } = mintExecutionToken(keys, A);
  const ok = verifyExecutionToken(keys, token, A);

  it("accepts the token with the binding it was made for, and returns its hash", () => {
    expect(ok).toEqual({ ok: true, tokenHash: createHash("sha256").update(token).digest("hex") });
  });

  it("refuses every other binding: field by field, and the other tenant's row", () => {
    const changed: Partial<TokenBinding>[] = [
      { tokenId: ID(9) },
      { actionId: ID(9) },
      { orgId: ID(9) },
      { snapshotHash: hash("b") },
      { reservationId: ID(9) },
      { expiresAtSeconds: A.expiresAtSeconds + 1 },
    ];
    for (const c of changed)
      expect(verifyExecutionToken(keys, token, { ...A, ...c })).toEqual({ ok: false });
    expect(verifyExecutionToken(keys, token, B)).toEqual({ ok: false });
    expect(verifyExecutionToken(keys, mintExecutionToken(keys, B).token, A)).toEqual({ ok: false });
  });

  it("refuses a changed mac, token id, expiry or kid", () => {
    const [v, kid, id, exp, mac] = token.split(".") as [string, string, string, string, string];
    const flip = mac.startsWith("A") ? `B${mac.slice(1)}` : `A${mac.slice(1)}`;
    const forged = [
      [v, kid, id, exp, flip],
      [v, kid, ID(9), exp, mac],
      [v, kid, id, String(Number(exp) + 1), mac],
      [v, "k1", id, exp, mac],
      [v, "k3", id, exp, mac],
    ].map((p) => p.join("."));
    for (const f of forged) expect(verifyExecutionToken(keys, f, A)).toEqual({ ok: false });
  });

  it("refuses garbage with the same answer and no throw", () => {
    for (const j of ["", "lrx1", "a.b.c.d.e", null, undefined, 7]) {
      expect(verifyExecutionToken(keys, j as string, A)).toEqual({ ok: false });
    }
  });
});

describe("keys from the environment", () => {
  it("rotates: the old key still verifies, the active key signs", () => {
    const oldToken = mintExecutionToken(onlyOld, A).token;
    expect(oldToken.split(".")[1]).toBe("k1");
    expect(verifyExecutionToken(keys, oldToken, A)).toEqual({
      ok: true,
      tokenHash: createHash("sha256").update(oldToken).digest("hex"),
    });
    expect(mintExecutionToken(keys, A).kid).toBe("k2");
    // a key that was dropped no longer verifies
    expect(
      verifyExecutionToken(
        loadTokenKeys({ LEVYRAIL_TOKEN_KEYS: `k2=${SECRET_2}`, LEVYRAIL_TOKEN_ACTIVE_KID: "k2" }),
        oldToken,
        A,
      ),
    ).toEqual({ ok: false });
  });

  it("refuses to start without an active key, with a short key or a bad kid, naming the variable and never the key", () => {
    const bad: Record<string, string | undefined>[] = [
      {},
      { LEVYRAIL_TOKEN_KEYS: `k1=${SECRET_1}` },
      { LEVYRAIL_TOKEN_ACTIVE_KID: "k1" },
      { LEVYRAIL_TOKEN_KEYS: `k1=${SECRET_1}`, LEVYRAIL_TOKEN_ACTIVE_KID: "k2" },
      {
        LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(31, 1).toString("base64url")}`,
        LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
      },
      { LEVYRAIL_TOKEN_KEYS: `k.1=${SECRET_1}`, LEVYRAIL_TOKEN_ACTIVE_KID: "k.1" },
      { LEVYRAIL_TOKEN_KEYS: `k1=${SECRET_1},k1=${SECRET_2}`, LEVYRAIL_TOKEN_ACTIVE_KID: "k1" },
      { LEVYRAIL_TOKEN_KEYS: `k1=${SECRET_1}=`, LEVYRAIL_TOKEN_ACTIVE_KID: "k1" },
      { LEVYRAIL_TOKEN_KEYS: `k1=${SECRET_1},`, LEVYRAIL_TOKEN_ACTIVE_KID: "k1" },
    ];
    for (const env of bad) {
      let message = "";
      try {
        loadTokenKeys(env);
      } catch (e) {
        expect(e).toBeInstanceOf(TokenKeyError);
        message = (e as Error).message;
      }
      expect(message).toMatch(/LEVYRAIL_TOKEN/);
      expect(message).not.toContain(SECRET_1);
    }
  });

  it("holds no way to print the keys", () => {
    expect(JSON.stringify(keys)).not.toContain(SECRET_1);
    expect(inspect(keys, { depth: 4, showHidden: true })).not.toContain(SECRET_1);
    expect(JSON.stringify(Object.values(keys))).not.toContain(SECRET_2);
  });
});

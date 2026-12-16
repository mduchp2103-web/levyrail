// REAL POSTGRES: the worker's receipt signing key, read from the environment and checked against
// its row (ADR-018a §2.2; §4 test 5, the key part). receipt_signing_keys is a global reference
// table with no tenant data, so the two-tenant rule does not apply to this file; the signing job
// itself, which touches tenant data, is tested with two tenants in its own file.
import { createHash, generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SIGNING_RECHECK_MS,
  SigningGate,
  type SigningKey,
  checkSigningKey,
  readSigningConfig,
} from "../src/receipt-signing.js";

const ISS = "https://api.keys.example";

/** A fresh Ed25519 key: its PKCS#8 base64 (the variable), raw public key and kid. */
const newKey = (month = "202612") => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const b64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const d = privateKey.export({ format: "jwk" }).d ?? "";
  const kid = `lr-${month}-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  return { b64, raw, d, kid };
};
const envOf = (k: ReturnType<typeof newKey>, issuer = ISS) => ({
  LEVYRAIL_RECEIPT_SIGNING_KEY: k.b64,
  LEVYRAIL_RECEIPT_SIGNING_KID: k.kid,
  LEVYRAIL_RECEIPT_ISSUER: issuer,
});
const configured = (k: ReturnType<typeof newKey>, issuer = ISS): SigningKey => {
  const c = readSigningConfig(envOf(k, issuer), "production");
  if (c.state !== "configured") throw new Error(`not configured: ${c.reason}`);
  return c.key;
};

describe("readSigningConfig (no database)", () => {
  it("no key is not_configured; a key that is not Ed25519 PKCS#8 base64 is key_malformed", () => {
    const k = newKey();
    expect(readSigningConfig({}, "production")).toEqual({
      state: "off",
      kid: null,
      reason: "not_configured",
    });
    expect(
      readSigningConfig({ ...envOf(k), LEVYRAIL_RECEIPT_SIGNING_KEY: "" }, "production"),
    ).toMatchObject({
      state: "off",
      reason: "not_configured",
    });
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 })
      .privateKey.export({ format: "der", type: "pkcs8" })
      .toString("base64");
    const trailing = Buffer.concat([Buffer.from(k.b64, "base64"), Buffer.from([0, 0, 0])]);
    for (const bad of [
      "not base64!",
      `${k.b64}x`,
      k.b64.slice(4),
      rsa,
      Buffer.from("x").toString("base64"),
      trailing.toString("base64"),
    ]) {
      expect(
        readSigningConfig({ ...envOf(k), LEVYRAIL_RECEIPT_SIGNING_KEY: bad }, "production"),
      ).toEqual({
        state: "off",
        kid: k.kid,
        reason: "key_malformed",
      });
    }
  });

  it("another key type whose public key is 32 bytes, with a kid of that key, is key_malformed", () => {
    const k = newKey();
    for (const other of [
      generateKeyPairSync("x25519"),
      generateKeyPairSync("ec", { namedCurve: "P-256" }),
      generateKeyPairSync("ed448"),
    ]) {
      const raw = Buffer.from(other.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
      const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
      const b64 = other.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
      expect(
        readSigningConfig(
          { ...envOf(k), LEVYRAIL_RECEIPT_SIGNING_KEY: b64, LEVYRAIL_RECEIPT_SIGNING_KID: kid },
          "production",
        ),
      ).toEqual({ state: "off", kid, reason: "key_malformed" });
    }
  });

  it("a kid missing, malformed or of another key is kid_malformed; a bad issuer is issuer_malformed", () => {
    const k = newKey();
    const other = newKey();
    // A kid that is not a kid is never kept (nor logged); a well-formed kid of another key is.
    for (const [kid, kept] of [
      ["", null],
      ["lr-202613-00000000", null],
      [k.kid.toUpperCase(), null],
      [`${k.kid}\n`, null],
      [k.b64, null],
      [other.kid, other.kid],
    ] as const) {
      expect(
        readSigningConfig({ ...envOf(k), LEVYRAIL_RECEIPT_SIGNING_KID: kid }, "production"),
      ).toEqual({ state: "off", kid: kept, reason: "kid_malformed" });
    }
    for (const issuer of [
      "",
      "https://api.keys.example/",
      "https://API.keys.example",
      "http://localhost:3000",
    ]) {
      expect(readSigningConfig(envOf(k, issuer), "production")).toEqual({
        state: "off",
        kid: k.kid,
        reason: "issuer_malformed",
      });
    }
    // As the API: http://localhost only in development, never in staging or production.
    for (const issuer of ["http://localhost:3000", "http://127.0.0.1:3000"]) {
      expect(readSigningConfig(envOf(k, issuer), "staging")).toEqual({
        state: "off",
        kid: k.kid,
        reason: "issuer_malformed",
      });
    }
    expect(readSigningConfig(envOf(k, "http://localhost:3000"), "development").state).toBe(
      "configured",
    );
  });

  it("a key pasted with a trailing newline or wrapped at 64 columns reads as the same key", () => {
    const k = newKey();
    const wrapped = `${(k.b64.match(/.{1,64}/g) ?? []).join("\n")}\n`;
    for (const pasted of [`${k.b64}\n`, ` ${k.b64}\r\n`, wrapped]) {
      const c = readSigningConfig(
        { ...envOf(k), LEVYRAIL_RECEIPT_SIGNING_KEY: pasted },
        "production",
      );
      expect(c.state).toBe("configured");
      if (c.state === "configured") expect(Buffer.from(c.key.publicKey).equals(k.raw)).toBe(true);
    }
    // Whitespace only is no key at all; other characters still make it malformed.
    expect(
      readSigningConfig({ ...envOf(k), LEVYRAIL_RECEIPT_SIGNING_KEY: " \n" }, "production"),
    ).toMatchObject({ state: "off", reason: "not_configured" });
    expect(
      readSigningConfig({ ...envOf(k), LEVYRAIL_RECEIPT_SIGNING_KEY: `${k.b64}.` }, "production"),
    ).toMatchObject({ state: "off", reason: "key_malformed" });
  });

  it("a configured key derives its public key, and printing the config shows no key material", () => {
    const k = newKey();
    const c = readSigningConfig(envOf(k), "production");
    expect(c.state).toBe("configured");
    if (c.state !== "configured") return;
    expect(Buffer.from(c.key.publicKey).equals(k.raw)).toBe(true);
    expect(c.key).toMatchObject({ kid: k.kid, issuer: ISS });
    const shown = [inspect(c, { depth: 8 }), JSON.stringify(c), inspect(c.key.privateKey)].join(
      "\n",
    );
    expect(shown).not.toContain(k.b64);
    expect(shown).not.toContain(k.b64.slice(-44));
    expect(shown).not.toContain(k.d);
  });
});

describePg("checkSigningKey and SigningGate (real Postgres)", () => {
  let pgx: FreshPostgres;
  const first = newKey();
  beforeAll(async () => {
    pgx = await freshPostgres();
    // The first key of an issuer may be active at once.
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      first.kid,
      first.raw,
      ISS,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });
  const add = (
    k: ReturnType<typeof newKey>,
    issuer: string,
    activation = "now() + interval '25 hours'",
  ) =>
    pgx.adminPool.query(`select add_receipt_signing_key($1, $2, $3, ${activation})`, [
      k.kid,
      k.raw,
      issuer,
    ]);

  it("usable only for an active row of this issuer and kid, neither retired nor revoked", async () => {
    const now = new Date();
    expect(await checkSigningKey(pgx.worker, configured(first), now)).toEqual({ usable: true });
    // No row at all, and a row of another issuer only.
    const none = newKey();
    expect(await checkSigningKey(pgx.worker, configured(none), now)).toEqual({
      usable: false,
      reason: "key_not_found",
    });
    const elsewhere = newKey();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      elsewhere.kid,
      elsewhere.raw,
      "https://api.other.example",
    ]);
    expect(await checkSigningKey(pgx.worker, configured(elsewhere), now)).toEqual({
      usable: false,
      reason: "key_not_found",
    });
    // The row is compared with the key that signs: a private key of another key pair under this
    // kid is key_mismatch even when the public key carried beside it is the row's, and a stale
    // public key beside the right private key changes nothing (the database's own checks keep
    // such keys out, so they are built here).
    const stranger = configured(newKey()).privateKey;
    expect(
      await checkSigningKey(pgx.worker, { ...configured(first), privateKey: stranger }, now),
    ).toEqual({ usable: false, reason: "key_mismatch" });
    expect(
      await checkSigningKey(pgx.worker, { ...configured(first), publicKey: newKey().raw }, now),
    ).toEqual({ usable: true });
    // A second key of the issuer activates 25 hours later.
    const second = newKey();
    await add(second, ISS);
    expect(await checkSigningKey(pgx.worker, configured(second), now)).toEqual({
      usable: false,
      reason: "not_active",
    });
    // Active from activated_at itself, as the database's own check (activated_at <= now).
    const [row] = (
      await pgx.adminPool.query<{ at: Date }>(
        "select activated_at as at from receipt_signing_keys where kid = $1",
        [second.kid],
      )
    ).rows;
    const at = row?.at ?? new Date(0);
    expect(
      await checkSigningKey(pgx.worker, configured(second), new Date(at.getTime() - 1)),
    ).toEqual({ usable: false, reason: "not_active" });
    expect(await checkSigningKey(pgx.worker, configured(second), at)).toEqual({ usable: true });
    expect(
      await checkSigningKey(
        pgx.worker,
        configured(second),
        new Date(now.getTime() + 26 * 3_600_000),
      ),
    ).toEqual({ usable: true });
    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [second.kid]);
    expect(
      await checkSigningKey(
        pgx.worker,
        configured(second),
        new Date(now.getTime() + 26 * 3_600_000),
      ),
    ).toEqual({ usable: false, reason: "retired" });
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [second.kid]);
    expect(
      await checkSigningKey(
        pgx.worker,
        configured(second),
        new Date(now.getTime() + 26 * 3_600_000),
      ),
    ).toEqual({ usable: false, reason: "revoked" });
  });

  it("the gate reads the row at most every 10 minutes while off, logs one line per change, and turns off on a refusal", async () => {
    const lines: string[] = [];
    const later = newKey();
    await add(later, ISS);
    const gate = new SigningGate(readSigningConfig(envOf(later), "production"), (l) =>
      lines.push(l),
    );
    const t0 = Date.now();
    let reads = 0;
    const counting = new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "select") reads++;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    expect(await gate.refresh(counting, new Date(t0))).toBe(false);
    expect(await gate.refresh(counting, new Date(t0 + SIGNING_RECHECK_MS - 1))).toBe(false);
    expect(reads).toBe(1);
    expect(lines).toEqual([`receipt_signing_unavailable kid=${later.kid} reason=not_active`]);
    // 26 hours on, the key is active: signing turns on, with no further line.
    const on = new Date(t0 + 26 * 3_600_000);
    expect(await gate.refresh(counting, on)).toBe(true);
    expect(gate.on).toBe(true);
    expect(reads).toBe(2);
    expect(await gate.refresh(counting, new Date(on.getTime() + 1))).toBe(true);
    expect(reads).toBe(2);
    // A refusal receipt_key_unusable turns it off at once; the row is read again 10 minutes on.
    gate.turnOff(on, "key_unusable");
    expect(gate.on).toBe(false);
    expect(lines.at(-1)).toBe(`receipt_signing_unavailable kid=${later.kid} reason=key_unusable`);
    expect(await gate.refresh(counting, new Date(on.getTime() + SIGNING_RECHECK_MS - 1))).toBe(
      false,
    );
    expect(reads).toBe(2);
    expect(await gate.refresh(counting, new Date(on.getTime() + SIGNING_RECHECK_MS))).toBe(true);
    expect(reads).toBe(3);
    // The same refusal again after signing came back on is a new change: a second line.
    const again = new Date(on.getTime() + SIGNING_RECHECK_MS + 1);
    gate.turnOff(again, "key_unusable");
    expect(lines.filter((l) => l.endsWith("reason=key_unusable"))).toHaveLength(2);
    expect(await gate.refresh(counting, new Date(again.getTime() + SIGNING_RECHECK_MS))).toBe(true);
    expect(reads).toBe(4);
    // Not configured: one line, no read, ever.
    const quiet: string[] = [];
    const none = new SigningGate(readSigningConfig({}, "production"), (l) => quiet.push(l));
    for (let i = 0; i < 3; i++)
      expect(await none.refresh(counting, new Date(t0 + i * SIGNING_RECHECK_MS))).toBe(false);
    expect(quiet).toEqual(["receipt_signing_unavailable kid=- reason=not_configured"]);
    expect(reads).toBe(4);
    // A KID variable holding the key text, or a kid with a newline: logged as no kid at all.
    for (const kid of [later.b64, `${later.kid}\n`]) {
      const said: string[] = [];
      const bad = new SigningGate(
        readSigningConfig({ ...envOf(later), LEVYRAIL_RECEIPT_SIGNING_KID: kid }, "production"),
        (l) => said.push(l),
      );
      expect(await bad.refresh(counting, new Date(t0))).toBe(false);
      expect(said).toEqual(["receipt_signing_unavailable kid=- reason=kid_malformed"]);
    }
    expect(reads).toBe(4);
    const shown = [
      ...lines,
      ...quiet,
      inspect(gate, { depth: 8 }),
      inspect(none, { depth: 8 }),
    ].join("\n");
    for (const secret of [later.b64, later.b64.slice(-44), later.d])
      expect(shown).not.toContain(secret);
  });

  it("a failed read of the key row turns nothing on, logs one line without the error, never throws, and is read again 10 minutes on", async () => {
    const lines: string[] = [];
    const gate = new SigningGate(readSigningConfig(envOf(first), "production"), (l) =>
      lines.push(l),
    );
    // A fake driver error, marked as test-only; none of its text may reach the log.
    const simulated = "TEST-ONLY simulated driver error (not a real credential)";
    const failing = new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "select")
          return () => {
            throw new Error(simulated);
          };
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const t0 = Date.now();
    expect(await gate.refresh(failing, new Date(t0))).toBe(false);
    expect(await gate.refresh(failing, new Date(t0 + SIGNING_RECHECK_MS))).toBe(false);
    expect(gate.on).toBe(false);
    expect(lines).toEqual([`receipt_signing_unavailable kid=${first.kid} reason=key_check_failed`]);
    expect(lines.join("\n")).not.toContain("TEST-ONLY");
    // The database back: the next read turns signing on.
    expect(await gate.refresh(pgx.worker, new Date(t0 + 2 * SIGNING_RECHECK_MS))).toBe(true);
  });

  it("a refusal while a read is under way wins: the read that ends afterwards does not turn signing on", async () => {
    const lines: string[] = [];
    const gate = new SigningGate(readSigningConfig(envOf(first), "production"), (l) =>
      lines.push(l),
    );
    const t0 = Date.now();
    // The read waits on a lock the test holds, so the refusal lands while it is under way.
    const locker = await pgx.adminPool.connect();
    await locker.query("begin");
    await locker.query("lock table receipt_signing_keys in access exclusive mode");
    const pending = gate.refresh(pgx.worker, new Date(t0));
    gate.turnOff(new Date(t0), "key_unusable");
    await locker.query("commit");
    locker.release();
    expect(await pending).toBe(false);
    expect(gate.on).toBe(false);
    expect(lines).toEqual([`receipt_signing_unavailable kid=${first.kid} reason=key_unusable`]);
  });
});

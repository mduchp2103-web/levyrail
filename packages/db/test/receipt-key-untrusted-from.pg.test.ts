// REAL POSTGRES: ADR-023 §4.3 and §6, #1401. A revoked receipt key carries `untrusted_from`, the earliest
// time its private key may have been in other hands: set once, with `revoked_at`, inside the key's life.
// The keys are global (no tenant); the reader gives both orgs the same rows.
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { listReceiptSigningKeys, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const ISS = "https://api.untrusted.example";
const SIGNATURES = [
  "revoke_receipt_signing_key(text,text)",
  "revoke_receipt_signing_key(text,text,timestamptz)",
];
const newKey = () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  return { raw, kid: `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}` };
};

describePg("untrusted_from of a revoked receipt key (real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A key of an issuer of its own, so that no 24-hour rule applies. */
  const add = async () => {
    const k = newKey();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [k.kid, k.raw, `${ISS}:${String(1000 + ++n)}`]); // prettier-ignore
    return k.kid;
  };
  const revoke = (kid: string, reason: string, from?: string | null) =>
    from === undefined
      ? pgx.adminPool.query("select revoke_receipt_signing_key($1, $2)", [kid, reason])
      : pgx.adminPool.query("select revoke_receipt_signing_key($1, $2, $3::timestamptz)", [kid, reason, from]); // prettier-ignore
  /** The stored times as text, to the microsecond. */
  const row = async (kid: string) =>
    (
      await pgx.adminPool.query<{ c: string; r: string | null; u: string | null; why: string }>(
        `select created_at::text c, revoked_at::text r, untrusted_from::text u, revoke_reason why
           from receipt_signing_keys where kid = $1`,
        [kid],
      )
    ).rows[0];
  const later = () => new Promise((r) => setTimeout(r, 15));

  it("takes the time that the person gives, once; the first one stays", async () => {
    const kid = await add();
    await later();
    const at = (await pgx.adminPool.query<{ t: string }>("select clock_timestamp()::text t")).rows[0]?.t ?? ""; // prettier-ignore
    await later();
    await revoke(kid, "compromised", at);
    const first = await row(kid);
    expect(first).toMatchObject({ u: at, why: "compromised" });
    expect([first?.c === at, first?.r === at]).toEqual([false, false]);
    await revoke(kid, "compromised", null);
    await revoke(kid, "other");
    expect(await row(kid)).toEqual(first);
  });

  it("nobody can say when: it is the key's created_at; a lost key: the revocation's own time", async () => {
    for (const reason of ["compromised", "other"])
      for (const from of [undefined, null]) {
        const kid = await add();
        await later();
        await revoke(kid, reason, from);
        const r = await row(kid);
        expect([r?.u === r?.c, r?.u === r?.r]).toEqual([true, false]);
      }
    for (const from of [undefined, null]) {
      const kid = await add();
      await later();
      await revoke(kid, "lost", from);
      const r = await row(kid);
      expect([r?.u === r?.c, r?.u === r?.r]).toEqual([false, true]);
    }
  });

  it("refuses a time outside the key's life and a time for a lost key; the key is then not revoked", async () => {
    const kid = await add();
    for (const [reason, from, message] of [
      ["compromised", "2020-01-01T00:00:00Z", /before the key was added/],
      ["compromised", "-infinity", /before the key was added/],
      ["other", "2999-01-01T00:00:00Z", /in the future/],
      ["other", "infinity", /in the future/],
      ["lost", "2026-12-20T00:00:00Z", /takes no time/],
      ["stolen", null, /receipt_signing_keys_revoke_reason/],
    ] as const)
      await expectDbError(revoke(kid, reason, from), message);
    await expectDbError(revoke("lr-202612-00000000", "other", null), /unknown kid/);
    expect(await row(kid)).toMatchObject({ r: null, u: null, why: null });
  });

  it("a statement of the owner obeys the same rules, and the row cannot hold one time without the other", async () => {
    const set = (kid: string, what: string) =>
      pgx.adminPool.query(`update receipt_signing_keys set ${what} where kid = $1`, [kid]);
    const live = await add();
    await expectDbError(set(live, "untrusted_from = now()"), /only retired_at and revoked_at/);
    const direct = await add();
    await later();
    await set(direct, "revoked_at = '2999-01-01', revoke_reason = 'other'");
    const r = await row(direct);
    expect(r?.u).toBe(r?.c);
    for (const what of [
      "untrusted_from = null",
      "untrusted_from = revoked_at",
      "revoked_at = null, revoke_reason = null, untrusted_from = null",
    ])
      await expectDbError(set(direct, what), /only retired_at and revoked_at/);
    // the CHECK alone, with the guard off
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      for (const what of [
        "revoked_at = now(), revoke_reason = 'other'",
        "untrusted_from = created_at",
        "revoked_at = now(), revoke_reason = 'other', untrusted_from = created_at - interval '1 second'",
        "revoked_at = now(), revoke_reason = 'other', untrusted_from = now() + interval '1 second'",
      ])
        await expectDbError(
          c.query(`update receipt_signing_keys set ${what} where kid = $1`, [live]),
          /receipt_signing_keys_untrusted_from/,
        );
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
  });

  it("no runtime role may revoke, by either form", async () => {
    for (const role of [
      "levyrail_app",
      "levyrail_auth",
      "levyrail_ops",
      "levyrail_worker",
      "public",
    ])
      for (const f of SIGNATURES) {
        const { rows } = await pgx.adminPool.query<{ ok: boolean }>("select has_function_privilege($1, $2, 'execute') as ok", [role, f]); // prettier-ignore
        expect(rows[0]?.ok, `${role} ${f}`).toBe(false);
      }
  });

  it("the reader returns it, the same in both orgs: null for a key that is not revoked", async () => {
    const [live, gone] = [await add(), await add()];
    await later();
    await revoke(gone, "compromised", null);
    const orgs = [await createOrg(pgx.admin, "UntrA"), await createOrg(pgx.admin, "UntrB")];
    for (const [kid, revoked] of [
      [live, false],
      [gone, true],
    ] as const) {
      const issuer = (await pgx.adminPool.query<{ issuer: string }>("select issuer from receipt_signing_keys where kid = $1", [kid])).rows[0]?.issuer ?? ""; // prettier-ignore
      const plain = await listReceiptSigningKeys(pgx.app, issuer);
      expect(plain).toHaveLength(1);
      expect(plain[0]?.untrustedFrom).toEqual(revoked ? plain[0]?.createdAt : null);
      for (const org of orgs)
        expect(await withOrg(pgx.app, org, (tx) => listReceiptSigningKeys(tx, issuer))).toEqual(plain); // prettier-ignore
    }
  });

  it("a key revoked before this migration gets its created_at, and nothing else of any key changes", async () => {
    const dir = new URL("../drizzle/", import.meta.url);
    const file = readdirSync(dir).find((f) => f.endsWith("_receipt_key_untrusted_from.sql")) ?? "";
    const backfill = readFileSync(new URL(file, dir), "utf8")
      .split("--> statement-breakpoint")
      .find((s) => /^UPDATE receipt_signing_keys/m.test(s));
    if (backfill === undefined) throw new Error("no backfill");
    const [old, live] = [await add(), await add()];
    await later();
    await revoke(old, "compromised", null);
    const all = async () =>
      (
        await pgx.adminPool.query<Record<string, unknown>>(
          "select * from receipt_signing_keys order by kid",
        )
      ).rows;
    const before = await all();
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query("alter table receipt_signing_keys drop constraint receipt_signing_keys_untrusted_from"); // prettier-ignore
      await c.query("update receipt_signing_keys set untrusted_from = null where kid = $1", [old]);
      await c.query(backfill);
      const after = (await c.query("select * from receipt_signing_keys order by kid")).rows;
      expect(after).toEqual(before);
      expect((after as { kid: string; untrusted_from: unknown }[]).find((k) => k.kid === live)?.untrusted_from).toBeNull(); // prettier-ignore
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});

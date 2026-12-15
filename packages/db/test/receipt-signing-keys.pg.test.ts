// REAL POSTGRES: migration 0114 (ADR-018a PR1, §4 tests 1, 4 and 8). The public keys that sign
// receipts (a global table only the owner's three functions write) and the table of signatures
// (tenant rows, written only by the owner, deleted only by erasure). Tenants A and B, a site each.
import { createHash, generateKeyPairSync } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const ROLES = ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker", "public"];
const FUNCTIONS = [
  "add_receipt_signing_key(text,bytea,text,timestamptz)",
  "retire_receipt_signing_key(text)",
  "revoke_receipt_signing_key(text,text)",
];
const HOUR = 3_600_000;

/** A fresh Ed25519 key: its raw 32-byte public key and its kid (ADR-018a §2.1). */
const newKey = (month = "202612") => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x ?? "";
  const raw = Buffer.from(x, "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { raw, kid: `lr-${month}-${h}` };
};

describePg("receipt signing keys and signatures (0114, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant & { action: string; person: string }>;
  let n = 0;
  let signingKid = "";

  const add = (kid: string, raw: Buffer, issuer: string, activatedAt: Date | null = null) =>
    pgx.adminPool.query<{ kid: string; created_at: Date; activated_at: Date }>(
      "select * from add_receipt_signing_key($1, $2, $3, $4)",
      [kid, raw, issuer, activatedAt],
    );
  const key = async (kid: string) =>
    (
      await pgx.adminPool.query<{
        retired_at: Date | null;
        revoked_at: Date | null;
        revoke_reason: string | null;
      }>("select retired_at, revoked_at, revoke_reason from receipt_signing_keys where kid = $1", [
        kid,
      ])
    ).rows[0];
  /** A signature row as the owner writes it (the writer function comes in the next migration). */
  const sign = (c: { query: pg.Pool["query"] }, org: string, actionId: string, version = 1) => {
    const payload = Buffer.from(JSON.stringify({ action_id: actionId, n: ++n }));
    return c.query(
      `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
         payload_sha256, signature, basis_event_seq, basis_report_count)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, sha256($5), $6, 1, 0)`,
      [org, actionId, version, signingKid, payload, Buffer.alloc(64, n)],
    );
  };
  const signatures = (org: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from receipt_signatures where org_id = ${org}::uuid`,
    ).then((r) => Number(r[0]?.n ?? "0"));

  /** Until the backend `pid` waits on a lock. */
  const waitsOnLock = async (pid: number | undefined, what: string) => {
    for (let i = 0; ; i++) {
      const [x] = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from pg_stat_activity
            where pid = ${pid ?? 0} and wait_event_type = 'Lock'`,
      );
      if ((x?.n ?? 0) > 0) return;
      if (i > 500) throw new Error(`${what} never waited on a lock`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const pidOf = async (c: pg.PoolClient) =>
    (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const w = await withOrg(app, org, (tx) => workflow(tx, t, "w"));
      const a = await withOrg(app, org, (tx) => action(tx, t, w, `sig-${k}`));
      const p = await pgx.adminPool.query<{ id: string }>(
        `with p as (insert into people (id, email) values (gen_random_uuid(), $2) returning id)
         insert into users (id, org_id, display_name, person_id)
         select gen_random_uuid(), $1, 'owner', p.id from p returning person_id as id`,
        [org, `owner@${k.toLowerCase()}.example`],
      );
      ten[k] = { ...t, action: a.id, person: p.rows[0]?.id ?? "" };
    }
    const k = newKey();
    signingKid = k.kid;
    await add(k.kid, k.raw, "https://api.signer.example");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("test 1: a key's kid must name its public key; the length, algorithm and issuer are checked", async () => {
    const k = newKey();
    const iss = "https://api.one.example";
    const other = newKey();
    await expectDbError(add(other.kid, k.raw, iss), /receipt_signing_keys_kid/);
    await expectDbError(
      add(`lr-202613-${k.kid.slice(-8)}`, k.raw, iss),
      /receipt_signing_keys_kid/,
    );
    await expectDbError(
      add(k.kid, k.raw.subarray(0, 31), iss),
      /public_key_length|receipt_signing_keys_kid/,
    );
    await expectDbError(
      add(k.kid, k.raw, "https://api.one.example/"),
      /receipt_signing_keys_issuer/,
    );
    await expectDbError(add(k.kid, k.raw, "http://api.one.example"), /receipt_signing_keys_issuer/);
    for (const [col, v] of [
      ["alg", "RS256"],
      ["crv", "X25519"],
    ] as const)
      await expectDbError(
        pgx.adminPool.query(
          `insert into receipt_signing_keys (kid, alg, crv, public_key, issuer, activated_at)
           values ($1, $2, $3, $4, $5, statement_timestamp() + interval '1 minute')`,
          [k.kid, col === "alg" ? v : "EdDSA", col === "crv" ? v : "Ed25519", k.raw, iss],
        ),
        new RegExp(`receipt_signing_keys_${col}`),
      );
    const r = await add(k.kid, k.raw, iss);
    expect(r.rows[0]?.kid).toBe(k.kid);
  });

  it("test 1: no runtime role can write the keys or run the three key functions; the app reads them", async () => {
    const rows = await queryRows<{ who: string; what: string }>(
      pgx.admin,
      sql`select r.name as who, p.priv as what
            from (values ${sql.raw(ROLES.map((x) => `('${x}')`).join(", "))}) r(name),
                 (values ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
           where has_table_privilege(r.name, 'public.receipt_signing_keys', p.priv)
              or has_table_privilege(r.name, 'public.receipt_signatures', p.priv)
          union all
          select r.name, f.name
            from (values ${sql.raw(ROLES.map((x) => `('${x}')`).join(", "))}) r(name),
                 (values ${sql.raw(FUNCTIONS.map((x) => `('${x}')`).join(", "))}) f(name)
           where has_function_privilege(r.name, f.name::regprocedure, 'EXECUTE')`,
    );
    expect(rows).toEqual([]);
    const readers = await queryRows<{ who: string }>(
      pgx.admin,
      sql`select r.name as who
            from (values ${sql.raw(ROLES.map((x) => `('${x}')`).join(", "))}) r(name)
           where has_table_privilege(r.name, 'public.receipt_signing_keys', 'SELECT')
           order by 1`,
    );
    expect(readers.map((r) => r.who)).toEqual(["levyrail_app", "levyrail_worker"]);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(sql`select add_receipt_signing_key('x', '\\x00'::bytea, 'https://a.example')`),
      ),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(sql`update receipt_signing_keys set retired_at = now()`),
      ),
      /permission denied/,
    );
    const seen = await withOrg(app, ten.B.org, (tx) =>
      queryRows<{ kid: string }>(
        tx,
        sql`select kid from receipt_signing_keys where kid = ${signingKid}`,
      ),
    );
    expect(seen).toEqual([{ kid: signingKid }]);
  });

  it("test 1: only retired_at, or revoked_at with its reason, is set, once; nothing else changes, nothing is deleted", async () => {
    const k = newKey();
    await add(k.kid, k.raw, "https://api.two.example");
    for (const set of [
      "issuer = 'https://api.three.example'",
      "activated_at = now() + interval '1 day'",
      "public_key = decode(repeat('ab', 32), 'hex')",
      "created_at = created_at - interval '1 day'",
    ])
      await expectDbError(
        pgx.adminPool.query(`update receipt_signing_keys set ${set} where kid = $1`, [k.kid]),
        /only retired_at and revoked_at/,
      );
    const retired = await pgx.adminPool.query<{ retired_at: Date }>(
      "select * from retire_receipt_signing_key($1)",
      [k.kid],
    );
    const at = retired.rows[0]?.retired_at;
    expect(at).toBeInstanceOf(Date);
    // A second retire keeps the first time; clearing or moving it is refused.
    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [k.kid]);
    expect((await key(k.kid))?.retired_at).toEqual(at);
    for (const set of ["retired_at = null", "retired_at = retired_at + interval '1 second'"])
      await expectDbError(
        pgx.adminPool.query(`update receipt_signing_keys set ${set} where kid = $1`, [k.kid]),
        /only retired_at and revoked_at/,
      );
    await expectDbError(
      pgx.adminPool.query("select revoke_receipt_signing_key($1, 'stolen')", [k.kid]),
      /receipt_signing_keys_revoke_reason/,
    );
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'lost')", [k.kid]);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [k.kid]);
    expect(await key(k.kid)).toMatchObject({ revoke_reason: "lost" });
    for (const set of ["revoked_at = null, revoke_reason = null", "revoke_reason = 'other'"])
      await expectDbError(
        pgx.adminPool.query(`update receipt_signing_keys set ${set} where kid = $1`, [k.kid]),
        /only retired_at and revoked_at/,
      );
    await expectDbError(
      pgx.adminPool.query("delete from receipt_signing_keys where kid = $1", [k.kid]),
      /DELETE is not allowed/,
    );
    await expectDbError(
      pgx.adminPool.query("truncate receipt_signing_keys cascade"),
      /TRUNCATE is not allowed/,
    );
    await expectDbError(
      pgx.adminPool.query("select retire_receipt_signing_key('lr-202612-00000000')"),
      /unknown kid/,
    );
  });

  it("test 1: a key activates 24 hours after it is added, except the first of its issuer and one added when every other is revoked", async () => {
    const iss = "https://api.rotate.example";
    const [k1, k2, k3, k4] = [newKey(), newKey(), newKey(), newKey()];
    // The first key of an issuer may sign at once.
    await add(k1.kid, k1.raw, iss);
    // The next one may not, nor after 23 hours; 24 hours is enough.
    await expectDbError(add(k2.kid, k2.raw, iss), /at least 24 hours/);
    await expectDbError(
      add(k2.kid, k2.raw, iss, new Date(Date.now() + 23 * HOUR)),
      /at least 24 hours/,
    );
    const r = await add(k2.kid, k2.raw, iss, new Date(Date.now() + 24 * HOUR + 60_000));
    const row = r.rows[0];
    expect(
      (row?.activated_at.getTime() ?? 0) - (row?.created_at.getTime() ?? 0),
    ).toBeGreaterThanOrEqual(24 * HOUR);
    // A key is never active before it is added.
    await expectDbError(
      add(k3.kid, k3.raw, iss, new Date(Date.now() - HOUR)),
      /before it is added/,
    );
    // A retired key still counts as usable for the rule: with k2 revoked and k1 only retired, the
    // next key still waits. Once every other key is revoked, a new key may sign at once (§2.7).
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [k2.kid]);
    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [k1.kid]);
    await expectDbError(add(k3.kid, k3.raw, iss), /at least 24 hours/);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [k1.kid]);
    await add(k3.kid, k3.raw, iss);
    // The rule is per issuer: another issuer's first key is not held back.
    await add(k4.kid, k4.raw, "https://api.elsewhere.example");
    // A new key is never born retired or revoked, even when the owner inserts it directly.
    const k5 = newKey();
    await expectDbError(
      pgx.adminPool.query(
        `insert into receipt_signing_keys (kid, alg, crv, public_key, issuer, activated_at, retired_at)
         values ($1, 'EdDSA', 'Ed25519', $2, 'https://api.direct.example', now() + interval '2 days', now())`,
        [k5.kid, k5.raw],
      ),
      /neither retired nor revoked/,
    );
  });

  it("test 1: a retire or revoke time is the time of the write, whatever the statement says", async () => {
    const k = newKey();
    await add(k.kid, k.raw, "https://api.times.example");
    const t0 = Date.now();
    await pgx.adminPool.query(
      "update receipt_signing_keys set retired_at = '2020-01-01' where kid = $1",
      [k.kid],
    );
    await pgx.adminPool.query(
      "update receipt_signing_keys set revoked_at = '2999-01-01', revoke_reason = 'other' where kid = $1",
      [k.kid],
    );
    const row = await key(k.kid);
    for (const at of [row?.retired_at, row?.revoked_at]) {
      expect(at?.getTime() ?? 0).toBeGreaterThanOrEqual(t0 - 5_000);
      expect(at?.getTime() ?? Infinity).toBeLessThanOrEqual(Date.now() + 5_000);
    }
  });

  it("test 1: a key is added under READ COMMITTED only (the per-issuer lock needs a fresh read)", async () => {
    const k = newKey();
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin isolation level repeatable read");
      await expectDbError(
        c.query("select add_receipt_signing_key($1, $2, 'https://api.rr.example')", [k.kid, k.raw]),
        /READ COMMITTED/,
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
    await add(k.kid, k.raw, "https://api.rr.example");
  });

  it("test 4: each org reads only its own signatures; no runtime role inserts, and a role given INSERT is still refused", async () => {
    await sign(pgx.adminPool, ten.A.org, ten.A.action);
    await sign(pgx.adminPool, ten.B.org, ten.B.action);
    const readers = await queryRows<{ who: string }>(
      pgx.admin,
      sql`select r.name as who
            from (values ${sql.raw(ROLES.map((x) => `('${x}')`).join(", "))}) r(name)
           where has_table_privilege(r.name, 'public.receipt_signatures', 'SELECT')
           order by 1`,
    );
    expect(readers.map((r) => r.who)).toEqual(["levyrail_app", "levyrail_worker"]);
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ org_id: string; action_id: string }>(
          tx,
          sql`select org_id, action_id from receipt_signatures`,
        ),
      );
      expect(rows).toEqual([{ org_id: ten[k].org, action_id: ten[k].action }]);
    }
    const none = await pgx.app.transaction((tx) =>
      queryRows(tx, sql`select 1 from receipt_signatures`),
    );
    expect(none).toEqual([]);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(sql`insert into receipt_signatures (id, org_id, action_id, receipt_version, kid,
          payload, payload_sha256, signature, basis_event_seq, basis_report_count)
          values (gen_random_uuid(), ${ten.A.org}::uuid, ${ten.A.action}::uuid, 2, ${signingKid},
            '\\x7b7d'::bytea, sha256('\\x7b7d'::bytea), decode(repeat('00', 64), 'hex'), 1, 0)`),
      ),
      /permission denied/,
    );
    // Even with a grant (none exists), the writer guard refuses anyone but the table's owner.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("create role receipt_sig_probe");
      await c.query("grant insert on receipt_signatures to receipt_sig_probe");
      await c.query("set local role receipt_sig_probe");
      await expectDbError(
        sign(c, ten.A.org, ten.A.action, 3),
        /written by record_receipt_signature only/,
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("test 4: a signature names an action of its own org, a known key, exact bytes; it is append-only", async () => {
    await expectDbError(sign(pgx.adminPool, ten.A.org, ten.B.action, 5), /org|same/i);
    const insert = (over: Record<string, string>) => {
      const v: Record<string, string> = {
        receipt_version: "7",
        kid: `'${signingKid}'`,
        payload: "'\\x7b7d'::bytea",
        payload_sha256: "sha256('\\x7b7d'::bytea)",
        signature: "decode(repeat('00', 64), 'hex')",
        basis_event_seq: "1",
        basis_report_count: "0",
        ...over,
      };
      return pgx.adminPool.query(
        `insert into receipt_signatures (id, org_id, action_id, ${Object.keys(v).join(", ")})
         values (gen_random_uuid(), $1, $2, ${Object.values(v).join(", ")})`,
        [ten.A.org, ten.A.action],
      );
    };
    await expectDbError(insert({ kid: "'lr-202612-00000000'" }), /receipt_signatures_kid/);
    await expectDbError(insert({ payload_sha256: "sha256('\\x7b7e'::bytea)" }), /payload_sha256/);
    await expectDbError(
      insert({ signature: "decode(repeat('00', 63), 'hex')" }),
      /signature_length/,
    );
    await expectDbError(
      insert({ signature: "decode(repeat('00', 65), 'hex')" }),
      /signature_length/,
    );
    await expectDbError(insert({ receipt_version: "0" }), /version_positive/);
    await expectDbError(
      insert({
        payload: "decode(repeat('20', 16385), 'hex')",
        payload_sha256: "sha256(decode(repeat('20', 16385), 'hex'))",
      }),
      /payload_size/,
    );
    await insert({});
    await expectDbError(insert({}), /receipt_signatures_version_kid_key/);
    // signed_at is the time of the write, never a value the writer passes (§2.4).
    const t0 = Date.now();
    await insert({ receipt_version: "9", signed_at: "'2020-01-01'" });
    const [v9] = await queryRows<{ signed_at: Date }>(
      pgx.admin,
      sql`select signed_at from receipt_signatures
          where action_id = ${ten.A.action}::uuid and receipt_version = 9`,
    );
    expect(new Date(v9?.signed_at ?? 0).getTime()).toBeGreaterThanOrEqual(t0 - 5_000);
    for (const q of [
      "update receipt_signatures set receipt_version = 8 where action_id = $1",
      "delete from receipt_signatures where action_id = $1",
    ])
      await expectDbError(pgx.adminPool.query(q, [ten.A.action]), /append-only/);
    await expectDbError(pgx.adminPool.query("truncate receipt_signatures"), /append-only/);
    // The erasure switch alone does not open the delete: the row's org must be erased.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('levyrail.erasure', 'on', true)");
      await expectDbError(
        c.query("delete from receipt_signatures where action_id = $1", [ten.A.action]),
        /append-only/,
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("test 8: the erasure deletes the org's signatures, one written while it runs included, and leaves the other org's", async () => {
    const before = await signatures(ten.B.org);
    const stored = await signatures(ten.A.org);
    expect(stored).toBeGreaterThan(0);
    const w = await pgx.adminPool.connect();
    const e = await pgx.adminPool.connect();
    const l = await pgx.adminPool.connect();
    let erasing: Promise<pg.QueryResult<{ class: string; rows: string }>> | undefined;
    let late: Promise<unknown> | undefined;
    try {
      // A signature under way when the erasure starts: the erasure waits for it, then deletes it.
      await w.query("begin");
      await sign(w, ten.A.org, ten.A.action, 20);
      await pgx.adminPool.query(
        "select lock_account($1::uuid, 'operator one', 'erasure request')",
        [ten.A.org],
      );
      // Each backend's pid before its connection is busy (a query would queue behind it).
      const [epid, lpid] = [await pidOf(e), await pidOf(l)];
      await e.query("begin");
      erasing = e.query<{ class: string; rows: string }>(
        "select class, rows from erase_account($1::uuid, 'operator one', 'request', false)",
        [ten.A.person],
      );
      erasing.catch(() => undefined);
      await waitsOnLock(epid, "the erasure");
      await w.query("commit");
      const out = Object.fromEntries((await erasing).rows.map((x) => [x.class, Number(x.rows)]));
      expect(out.receipt_signatures_deleted).toBe(stored + 1);
      // One that comes while the erasure is still open waits on its gate, then is refused.
      late = sign(l, ten.A.org, ten.A.action, 21);
      late.catch(() => undefined);
      await waitsOnLock(lpid, "the late signature");
      await e.query("commit");
      await expectDbError(late, /content_erased|erased/);
    } finally {
      await w.query("rollback").catch(() => undefined);
      await e.query("rollback").catch(() => undefined);
      await Promise.allSettled([erasing, late]);
      w.release();
      e.release();
      l.release();
    }
    expect(await signatures(ten.A.org)).toBe(0);
    expect(await signatures(ten.B.org)).toBe(before);
    await expectDbError(sign(pgx.adminPool, ten.A.org, ten.A.action, 22), /content_erased|erased/);
  });
});

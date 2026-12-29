// REAL POSTGRES: migration 0179 (ADR-023 §2.1 and §6 as amended for ADR-032 §3.6; C13's design note
// v2 §1 and §5): the leaves of verification signatures and the global slots, one per leaf over both
// kinds, before the kind-aware writer (0180): leaves are written here as the tables' owner. Tenants
// A and B (an org, a site, an agent with keys, an action and verifications each).
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("verification anchor leaves and the leaf slots (0179, real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "VLeaf");
    expect(x.ten.A.site).not.toBe(x.ten.B.site);
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await x.clear();
  });

  /** A verification of `k` signed 2 days ago, with a leaf at `leafIndex` of `batch`. */
  const vLeafOf = async (k: "A" | "B", batch: string, leafIndex: number) => {
    const s = await x.signVerification(k, 2);
    await x.verificationLeaf(
      { org: x.ten[k].org, signature: s.id, verification: s.verification, batch },
      { leafIndex },
    );
    return s;
  };
  const rLeafOf = async (k: "A" | "B", batch: string, leafIndex: number) => {
    const id = await x.signReceipt(k, 2);
    await x.receiptLeaf({ org: x.ten[k].org, signature: id, action: x.ten[k].action, batch }, leafIndex); // prettier-ignore
    return id;
  };
  const slots = async (batch: string) =>
    (
      await x.q<{ i: number; kind: string }>(
        "select leaf_index as i, kind from anchor_leaf_slots where batch_id = $1 order by 1",
        [batch],
      )
    ).rows.map((r) => `${String(r.i)}:${r.kind}`);

  it("grants and RLS: the app reads its org's verification leaves only; no runtime role reads or writes the slots", async () => {
    const rows = await x.q<{ who: string; t: string; p: string }>(
      `select r as who, t, p from unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker', 'public']) r,
         unnest(array['anchor_leaf_slots', 'verification_anchor_leaves']) t,
         unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
        where has_table_privilege(r, 'public.' || t, p) order by 1, 2, 3`,
    );
    // The worker is a member of levyrail_app (0107) and inherits its read, as for receipt leaves.
    expect(rows.rows).toEqual([
      { who: "levyrail_app", t: "verification_anchor_leaves", p: "SELECT" },
      { who: "levyrail_worker", t: "verification_anchor_leaves", p: "SELECT" },
    ]);
    const rls = await x.q<{ t: string; on: boolean }>(
      `select relname as t, relrowsecurity as on from pg_class
        where relname in ('anchor_leaf_slots', 'verification_anchor_leaves') order by 1`,
    );
    expect(rls.rows).toEqual([
      { t: "anchor_leaf_slots", on: true },
      { t: "verification_anchor_leaves", on: true },
    ]);
    const pol = await x.q(
      `select tablename as t, policyname as name, cmd, roles::text as roles, qual from pg_policies
        where tablename in ('anchor_leaf_slots', 'verification_anchor_leaves')`,
    );
    expect(pol.rows).toEqual([{ t: "verification_anchor_leaves", name: "verification_anchor_leaves_read",
      cmd: "SELECT", roles: "{levyrail_app}", qual: "app_org_visible(org_id)" }]); // prettier-ignore
    // The trigger functions are nobody's to call.
    const fns = ["anchor_leaf_guard()", "anchor_leaf_slot()", "verification_anchor_leaves_proof()"];
    const callable = await x.q(
      `select f, r from unnest($1::text[]) f,
         unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker', 'public']) r
        where has_function_privilege(r, f, 'EXECUTE')`,
      [fns],
    );
    expect(callable.rows).toEqual([]);
    // By trying: in A's, B's or no context, the API role reads no slot and writes no leaf.
    for (const ctx of [x.ten.A.org, x.ten.B.org, null]) {
      const run = (query: ReturnType<typeof sql>) =>
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query));
      await expectDbError(run(sql`select 1 from anchor_leaf_slots`), /permission denied/);
      await expectDbError(
        run(sql`insert into verification_anchor_leaves (id, org_id, verification_signature_id, verification_id,
                  batch_id, leaf_index, leaf_hash, salt, path) values (gen_random_uuid(), ${x.ten.A.org}::uuid,
                  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 0, '\\x00', '\\x00', '\\x00')`),
        /permission denied/,
      ); // prettier-ignore
    }
    await expectDbError(queryRows(pgx.worker, sql`select 1 from anchor_leaf_slots`), /permission denied/); // prettier-ignore
  });

  it("RLS, two tenants: each reads its own verification leaves only; no context reads none", async () => {
    const b = await x.ownerBatch();
    await vLeafOf("A", b, 0);
    await vLeafOf("B", b, 1);
    await vLeafOf("B", b, 2);
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(pgx.app, x.ten[k].org, (tx) =>
        queryRows<{ org: string }>(tx, sql`select org_id as org from verification_anchor_leaves`),
      );
      expect(seen.map((s) => s.org)).toEqual(k === "A" ? [x.ten.A.org] : [x.ten.B.org, x.ten.B.org]); // prettier-ignore
    }
    expect(await queryRows(pgx.app, sql`select 1 from verification_anchor_leaves`)).toEqual([]);
  });

  it("one index per leaf over both kinds: each leaf takes a slot of its kind; a slot taken by one kind refuses the other, both ways", async () => {
    const b = await x.ownerBatch();
    await rLeafOf("A", b, 3);
    await vLeafOf("B", b, 5);
    expect(await slots(b)).toEqual(["3:receipt", "5:verification"]);
    const v = await x.signVerification("B", 2);
    await expectDbError(
      x.verificationLeaf({ org: x.ten.B.org, signature: v.id, verification: v.verification, batch: b }, { leafIndex: 3 }), // prettier-ignore
      /anchor_leaf_slots_pk/,
    );
    const r = await x.signReceipt("A", 2);
    await expectDbError(
      x.receiptLeaf({ org: x.ten.A.org, signature: r, action: x.ten.A.action, batch: b }, 5),
      /anchor_leaf_slots_pk/,
    );
    // Nothing of the refused rows is left; the same index in another batch is free.
    expect(await slots(b)).toEqual(["3:receipt", "5:verification"]);
    const b2 = await x.ownerBatch();
    await x.verificationLeaf({ org: x.ten.B.org, signature: v.id, verification: v.verification, batch: b2 }, { leafIndex: 3 }); // prettier-ignore
    expect(await slots(b2)).toEqual(["3:verification"]);
  });

  it("a verification leaf: same tenant, its own signature and verification, signed before the cut, fits the tree", async () => {
    const b = await x.ownerBatch();
    const a = await x.signVerification("A", 3);
    const other = await x.w.create(x.ten.B);
    const ins = (org: string, sig: string, ver: string, o: { leafIndex?: number; path?: Buffer } = {}) =>
      x.verificationLeaf({ org, signature: sig, verification: ver, batch: b }, o); // prettier-ignore
    await expectDbError(ins(x.ten.B.org, a.id, a.verification), /org and verification/);
    await expectDbError(ins(x.ten.A.org, a.id, other.id), /org and verification/);
    await expectDbError(ins(x.ten.A.org, a.id, a.verification, { leafIndex: 16 }), /below its batch's tree_size/); // prettier-ignore
    await expectDbError(ins(x.ten.A.org, a.id, a.verification, { path: randomBytes(160) }), /log2/);
    // A batch cut before the signature: refused (the anchor means "existed before the cut").
    const early =
      (
        await x.q<{ id: string }>(
          `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                    values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
         insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
         select gen_random_uuid(), '2020-01-01', '2020-01-02T00:00:00Z', 16, $1, j.id from j returning id`,
          [randomBytes(32)],
        )
      ).rows[0]?.id ?? "";
    await expectDbError(
      x.verificationLeaf({ org: x.ten.A.org, signature: a.id, verification: a.verification, batch: early }), // prettier-ignore
      /before its batch's cut/,
    );
    await ins(x.ten.A.org, a.id, a.verification);
    expect(await x.count("select count(*) as n from verification_anchor_leaves")).toBe(1);
  });

  it("append-only: verification leaves and slots refuse update, delete and truncate, even for the owner; only the owner's erasure pass deletes", async () => {
    const b = await x.ownerBatch();
    await vLeafOf("A", b, 0);
    await vLeafOf("B", b, 1);
    for (const stmt of [
      `update verification_anchor_leaves set leaf_index = leaf_index where batch_id = '${b}'`,
      `delete from verification_anchor_leaves where batch_id = '${b}'`,
      "truncate verification_anchor_leaves",
      `update anchor_leaf_slots set kind = kind where batch_id = '${b}'`,
      `delete from anchor_leaf_slots where batch_id = '${b}'`,
      "truncate anchor_leaf_slots",
      "truncate receipt_anchor_batches cascade",
    ])
      await expectDbError(x.q(stmt), /append-only/);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('levyrail.erasure', 'on', true)");
      // The switch alone opens nothing: the org must be erased, and a slot must hold no leaf.
      for (const stmt of [
        "delete from verification_anchor_leaves",
        "delete from anchor_leaf_slots",
        "update verification_anchor_leaves set salt = salt",
        "update anchor_leaf_slots set kind = kind",
      ]) {
        await c.query("savepoint s");
        await expectDbError(c.query(stmt), /append-only/);
        await c.query("rollback to savepoint s");
      }
      const r = await c.query<{ id: string }>(
        `insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
         values (gen_random_uuid(), $1::uuid, $2::uuid[], $3, 'operator one', 'request', '{}'::jsonb) returning id`,
        [x.ten.B.person, [x.ten.B.org], "ab".repeat(32)],
      );
      await c.query(
        "insert into org_content_erasures (org_id, erased_at, erasure_request_id) values ($1, now(), $2)",
        [x.ten.B.org, r.rows[0]?.id],
      );
      // A role that RLS does not stop, given INSERT and DELETE: only the owner functions may insert,
      // and only the owner's erasure pass may delete.
      await c.query("create role verification_leaf_probe nologin bypassrls");
      await c.query("grant select, insert, delete on verification_anchor_leaves, anchor_leaf_slots to verification_leaf_probe"); // prettier-ignore
      await c.query("grant select on org_content_erasures to verification_leaf_probe");
      await c.query("set local role verification_leaf_probe");
      // Inserts copy a stored row (a new leaf index, so no key is hit): the writer guard refuses
      // them before any other trigger or constraint.
      for (const stmt of [
        "insert into verification_anchor_leaves select * from verification_anchor_leaves limit 1",
        "insert into anchor_leaf_slots (batch_id, leaf_index, kind) select batch_id, leaf_index + 100, kind from anchor_leaf_slots limit 1", // prettier-ignore
      ]) {
        await c.query("savepoint s");
        await expectDbError(c.query(stmt), /owner functions only/);
        await c.query("rollback to savepoint s");
      }
      await c.query("savepoint s");
      await expectDbError(
        c.query("delete from verification_anchor_leaves where org_id = $1", [x.ten.B.org]),
        /owner functions only/,
      );
      await c.query("rollback to savepoint s");
      await expectDbError(c.query("delete from anchor_leaf_slots"), /owner functions only/);
    } finally {
      await c.query("rollback");
      c.release();
    }
    expect(await x.count("select count(*) as n from verification_anchor_leaves")).toBe(2);
    expect(await slots(b)).toEqual(["0:verification", "1:verification"]);
  });

  it("the erasure guard is the last insert trigger of the verification leaves; the slot trigger runs after", async () => {
    const triggers = await queryRows<{ t: string; name: string; after: boolean }>(
      pgx.admin,
      sql`select tgrelid::regclass::text as t, tgname::text as name, tgtype & 2 = 0 as after from pg_trigger
           where tgrelid in ('verification_anchor_leaves'::regclass, 'receipt_anchor_leaves'::regclass)
             and not tgisinternal and tgtype & 4 > 0 order by 1, 3, 2`,
    );
    expect(triggers.map((t) => `${t.t} ${t.name}${t.after ? " (after)" : ""}`)).toEqual([
      "receipt_anchor_leaves receipt_anchor_leaves_0_writer",
      "receipt_anchor_leaves receipt_anchor_leaves_proof",
      "receipt_anchor_leaves receipt_anchor_leaves_same_org",
      "receipt_anchor_leaves zz_erasure_guard",
      "receipt_anchor_leaves receipt_anchor_leaves_slot (after)",
      "verification_anchor_leaves verification_anchor_leaves_0_writer",
      "verification_anchor_leaves verification_anchor_leaves_proof",
      "verification_anchor_leaves verification_anchor_leaves_same_org",
      "verification_anchor_leaves zz_erasure_guard",
      "verification_anchor_leaves verification_anchor_leaves_slot (after)",
    ]);
  });

  // Last: A is erased for good.
  it("erasure of A: its leaves of both kinds, their salts and slots go; its verification signatures stay; B's leaves and slots stay", async () => {
    const b = await x.ownerBatch();
    const aR = await rLeafOf("A", b, 0);
    const aV = await vLeafOf("A", b, 1);
    await rLeafOf("B", b, 2);
    await vLeafOf("B", b, 3);
    const salts = (
      await x.q<{ salt: Buffer }>(
        `select salt from verification_anchor_leaves where org_id = $1
         union all select salt from receipt_anchor_leaves where org_id = $1`,
        [x.ten.A.org],
      )
    ).rows.map((r) => r.salt);
    expect(salts.length).toBe(2);
    const bLeaves = await x.q(
      `select to_jsonb(l) as row from verification_anchor_leaves l where org_id = $1
       union all select to_jsonb(l) from receipt_anchor_leaves l where org_id = $1 order by 1`,
      [x.ten.B.org],
    );

    const counts = await x.erase("A");
    expect(counts.verification_anchor_leaves_deleted).toBe(1);
    expect(counts.receipt_anchor_leaves_deleted).toBe(1);
    expect(await x.count(
      `select (select count(*) from verification_anchor_leaves where org_id = $1 or salt = any($2::bytea[]))
            + (select count(*) from receipt_anchor_leaves where org_id = $1 or salt = any($2::bytea[])) as n`,
      [x.ten.A.org, salts])).toBe(0); // prettier-ignore
    expect(await slots(b)).toEqual(["2:receipt", "3:verification"]);
    // ADR-032 §3.9: the verification signature stays; the receipt signature goes (ADR-018a §2.8).
    expect(await x.count("select count(*) as n from verification_signatures where id = $1", [aV.id])).toBe(1); // prettier-ignore
    expect(await x.count("select count(*) as n from receipt_signatures where id = $1", [aR])).toBe(0); // prettier-ignore
    // B's rows are bit for bit the same, and B reads them; the batch stays.
    const after = await x.q(
      `select to_jsonb(l) as row from verification_anchor_leaves l where org_id = $1
       union all select to_jsonb(l) from receipt_anchor_leaves l where org_id = $1 order by 1`,
      [x.ten.B.org],
    );
    expect(after.rows).toEqual(bLeaves.rows);
    expect(await x.count("select count(*) as n from receipt_anchor_batches where id = $1", [b])).toBe(1); // prettier-ignore
    // An erased org's leaf is refused at the gate.
    await expectDbError(
      x.verificationLeaf({ org: x.ten.A.org, signature: aV.id, verification: aV.verification, batch: b }, { leafIndex: 9 }), // prettier-ignore
      /erased/,
    );
  });
});

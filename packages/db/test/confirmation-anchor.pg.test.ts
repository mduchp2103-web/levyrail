// REAL POSTGRES: the leaves of confirmation signatures (ADR-023 §2.1, third source; ADR-034 §3.3): their
// table and slots. Tenants A and B, a site each.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
describePg("the anchor leaves of confirmations (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "CLeaf");
    expect(x.ten.A.site).not.toBe(x.ten.B.site);
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await x.raw(async (c) => {
      for (const t of [
        "confirmation_anchor_leaves",
        "confirmation_signatures",
        "receipt_confirmations",
      ])
        // prettier-ignore
        await c.query(`delete from ${t}`);
    });
    await x.clear();
  });

  /** A confirmation of `k`'s action and its signature, signed `daysAgo` days before today. */
  const sign = async (k: K, daysAgo: number, o: { payload?: Buffer; signature?: Buffer } = {}) => {
    const [id, confirmation] = [randomUUID(), randomUUID()];
    const at = new Date(x.midnight.getTime() - daysAgo * 86_400_000 + 3_600_000);
    await x.raw(async (c) => {
      await c.query(
        `insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
         select $1, $2, $3, 1, sha256('r'), 'agency', u.id, $4 from users u where u.org_id = $2 and u.person_id = $5`,
        [confirmation, x.ten[k].org, x.ten[k].action, at, x.ten[k].person],
      );
      await c.query(
        `insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
         values ($1, $2, $3, $4, $5, sha256($5), $6, $7)`,
        [id, x.ten[k].org, confirmation, x.kid, o.payload ?? Buffer.from(`{"c":${String(++n)}}`), o.signature ?? randomBytes(64), at], // prettier-ignore
      );
    });
    return { id, confirmation };
  };
  const leaf = (
    v: { org: string; signature: string; confirmation: string; batch: string },
    index = 0,
    path = randomBytes(128),
  ) =>
    x.q(
      `insert into confirmation_anchor_leaves (id, org_id, confirmation_signature_id, confirmation_id, batch_id, leaf_index, leaf_hash, salt, path)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)`,
      [v.org, v.signature, v.confirmation, v.batch, index, randomBytes(32), randomBytes(32), path],
    );
  const leafOf = async (k: K, batch: string, index: number) => {
    const s = await sign(k, 2);
    await leaf({ org: x.ten[k].org, signature: s.id, confirmation: s.confirmation, batch }, index);
    return s;
  };
  const slots = async (batch: string) =>
    (await x.q<{ s: string }>("select leaf_index || ':' || kind as s from anchor_leaf_slots where batch_id = $1 order by leaf_index", [batch])).rows.map((r) => r.s); // prettier-ignore
  const leaves = () => x.count("select count(*) as n from confirmation_anchor_leaves");

  it("the app reads its own org's leaves only, and no runtime role writes one or calls a helper", async () => {
    const b = await x.ownerBatch();
    await leafOf("A", b, 0);
    await leafOf("B", b, 1);
    await leafOf("B", b, 2);
    const read = sql`select org_id as org from confirmation_anchor_leaves`;
    for (const [k, count] of [
      ["A", 1],
      ["B", 2],
    ] as const) {
      const seen = await withOrg(pgx.app, x.ten[k].org, (tx) => queryRows<{ org: string }>(tx, read)); // prettier-ignore
      expect(seen.map((s) => s.org)).toEqual(Array(count).fill(x.ten[k].org));
    }
    expect(await queryRows(pgx.app, read)).toEqual([]);
    const { rows } = await x.q<{ may: string }>(
      `select r || ' ' || p as may from unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker', 'public']) r,
              unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
        where has_table_privilege(r, 'confirmation_anchor_leaves', p)
       union all
       select r || ' ' || f from unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker', 'public']) r,
              unnest(array['confirmation_anchor_leaves_proof()', 'anchor_leaf_guard()']) f
        where has_function_privilege(r, f, 'EXECUTE') order by 1`,
    );
    // the worker inherits the app role's read, as for the other leaves
    expect(rows.map((r) => r.may)).toEqual(["levyrail_app SELECT", "levyrail_worker SELECT"]);
  });

  it("only the owner's functions write or delete a leaf, though a role holds the grant and passes RLS", async () => {
    const b = await x.ownerBatch();
    for (const [k, i] of [
      ["A", 0],
      ["B", 1],
    ] as const)
      await leafOf(k, b, i);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("create role confirmation_leaf_probe nologin bypassrls");
      await c.query("grant select, insert, delete on confirmation_anchor_leaves to confirmation_leaf_probe"); // prettier-ignore
      await c.query("set local role confirmation_leaf_probe");
      for (const q of [
        "insert into confirmation_anchor_leaves select * from confirmation_anchor_leaves limit 1",
        "delete from confirmation_anchor_leaves",
      ]) {
        await c.query("savepoint s");
        await expectDbError(c.query(q), /owner functions only/);
        await c.query("rollback to savepoint s");
      }
    } finally {
      await c.query("rollback");
      c.release();
    }
    expect(await leaves()).toBe(2);
  });

  it("a place in the tree is one leaf's over the three kinds, both ways", async () => {
    const b = await x.ownerBatch();
    await leafOf("A", b, 3);
    const v = await x.signVerification("B", 2);
    const vLeaf = (leafIndex: number) =>
      x.verificationLeaf({ org: x.ten.B.org, signature: v.id, verification: v.verification, batch: b }, { leafIndex }); // prettier-ignore
    await expectDbError(vLeaf(3), /anchor_leaf_slots_pk/);
    await vLeaf(5);
    const s = await sign("A", 2);
    const own = { org: x.ten.A.org, signature: s.id, confirmation: s.confirmation, batch: b };
    await expectDbError(leaf(own, 5), /anchor_leaf_slots_pk/);
    expect(await slots(b)).toEqual(["3:confirmation", "5:verification"]);
    await leaf({ ...own, batch: await x.ownerBatch() }, 5);
  });

  it("names its own signature and confirmation, of one org, signed before the cut, and fits the tree", async () => {
    const batch = await x.ownerBatch();
    const [a, other] = [await sign("A", 3), await sign("A", 3)];
    const own = { org: x.ten.A.org, signature: a.id, confirmation: a.confirmation, batch };
    await expectDbError(leaf({ ...own, org: x.ten.B.org }), /org and confirmation/);
    await expectDbError(leaf({ ...own, confirmation: other.confirmation }), /org and confirmation/);
    await expectDbError(leaf({ ...own, signature: randomUUID() }), /org and confirmation/);
    await expectDbError(leaf(own, 16), /below its batch's tree_size/);
    await expectDbError(leaf(own, 0, randomBytes(160)), /log2/);
    const early = await x.q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), '2020-01-01', '2020-01-02T00:00:00Z', 16, sha256('x'), j.id from j returning id`,
    );
    await expectDbError(leaf({ ...own, batch: early.rows[0]?.id ?? "" }), /before its batch's cut/);
    await leaf(own);
    await expectDbError(leaf(own, 1), /confirmation_anchor_leaves_signature_key/);
  });

  it("is append-only, for the owner too; the erasure's switch opens nothing of an org that is not erased", async () => {
    const b = await x.ownerBatch();
    await leafOf("A", b, 0);
    await leafOf("B", b, 1);
    const all = [
      "delete from confirmation_anchor_leaves",
      "update confirmation_anchor_leaves set salt = salt",
      // a slot stays as long as its leaf does
      "delete from anchor_leaf_slots",
    ];
    for (const q of [...all, "truncate confirmation_anchor_leaves"]) await expectDbError(x.q(q), /append-only/); // prettier-ignore
    for (const q of all)
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
          await tx.execute(sql.raw(q));
        }),
        /append-only/,
      );
    expect([await leaves(), await slots(b)]).toEqual([2, ["0:confirmation", "1:confirmation"]]);
  });

  it("an erasure removes the org's leaves with their salts and slots, and nobody writes it another", async () => {
    const batch = await x.ownerBatch();
    const a = await leafOf("A", batch, 0);
    await leafOf("B", batch, 1);
    expect((await x.erase("A")).confirmation_anchor_leaves_deleted).toBe(1);
    expect([await leaves(), await slots(batch)]).toEqual([1, ["1:confirmation"]]);
    await x.raw((c) =>
      c.query(
        `insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
         values ($1, $2, $3, $4, '{}', sha256('{}'), $5, now() - interval '3 days')`,
        [a.id, x.ten.A.org, a.confirmation, x.kid, randomBytes(64)],
      ),
    );
    await expectDbError(leaf({ org: x.ten.A.org, signature: a.id, confirmation: a.confirmation, batch }, 9), /erased/); // prettier-ignore
  });
});

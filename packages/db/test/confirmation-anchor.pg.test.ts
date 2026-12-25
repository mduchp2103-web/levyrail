// REAL POSTGRES: the leaves of confirmation signatures (ADR-023 §2.1, third source; ADR-034 §3.3): their
// table and slots, and the daily batch over the three kinds. The test plays the worker: it reads the input,
// builds the RFC 9162 tree itself and hands it to record_anchor_batch. Tenants A and B, a site each.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const sha = (...parts: Uint8Array[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const leafHash = (salt: Uint8Array, jws: string) => sha(Buffer.from([0]), salt, Buffer.from(jws));
const node = (l: Buffer, r: Buffer) => sha(Buffer.from([1]), l, r);
type K = "A" | "B";
interface In {
  cut_at: string;
  signature_id: string;
  jws: string;
  kind: string;
}

const treeOf = (rows: readonly In[]) => {
  const all: { row: In | null; salt: Buffer; hash: Buffer }[] = rows.map((row) => {
    const salt = randomBytes(32);
    return { row: row, salt, hash: leafHash(salt, row.jws) };
  });
  while (all.length < 16) all.push({ row: null, salt: randomBytes(32), hash: randomBytes(32) });
  all.sort((a, b) => Buffer.compare(a.hash, b.hash));
  const levels = [all.map((x) => x.hash)];
  for (let l = levels[0] ?? []; l.length > 1; levels.push(l))
    l = l.flatMap((h, i) => (i % 2 === 0 ? [node(h, l[i + 1] ?? h)] : []));
  const leaves = all.flatMap(({ row, salt }, index) => {
    const path = levels.slice(0, -1).map((l, d) => l[(index >> d) ^ 1] ?? Buffer.alloc(0));
    return row === null ? [] : [{ kind: row.kind, signature_id: row.signature_id, leaf_index: index, salt: salt.toString("hex"), path: Buffer.concat(path).toString("hex") }]; // prettier-ignore
  });
  return { cut: rows[0]?.cut_at ?? "", root: levels.at(-1)?.[0] ?? Buffer.alloc(0), leaves };
};
const rootOf = (salt: Buffer, jws: string, index: number, path: Buffer) => {
  let h = leafHash(salt, jws);
  for (let k = 0; k < path.length / 32; k++) {
    const sib = path.subarray(k * 32, k * 32 + 32);
    h = (index >> k) % 2 === 0 ? node(h, sib) : node(sib, h);
  }
  return h;
};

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
  const sign = async (
    k: K,
    daysAgo: number,
    o: { payload?: Buffer; signature?: Buffer; verification?: string } = {},
  ) => {
    const [id, confirmation] = [randomUUID(), randomUUID()];
    const at = new Date(x.midnight.getTime() - daysAgo * 86_400_000 + 3_600_000);
    await x.raw(async (c) => {
      await c.query(
        `insert into receipt_confirmations (id, org_id, action_id, verification_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
         select $1, $2, $3, $6, 1, sha256('r'), 'agency', u.id, $4 from users u where u.org_id = $2 and u.person_id = $5`,
        [confirmation, x.ten[k].org, o.verification === undefined ? x.ten[k].action : null, at, x.ten[k].person, o.verification ?? null], // prettier-ignore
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

  const buildJob = async () => {
    const token = randomUUID();
    const r = await x.q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), 'anchor_build', 'claimed', now(), now() + interval '10 minutes', $1, 1) returning id`,
      [token],
    );
    return { job: r.rows[0]?.id ?? "", token };
  };
  type Job = Awaited<ReturnType<typeof buildJob>>;
  const input = (j: Job) =>
    queryRows<In>(pgx.worker, sql`select cut_at::text as cut_at, signature_id, jws, kind from anchor_batch_input(${j.job}::uuid, ${j.token}::uuid)`); // prettier-ignore
  const record = async (
    j: Job,
    t: ReturnType<typeof treeOf>,
    given: readonly object[] = t.leaves,
  ) => {
    const [r] = await queryRows<{ id: string }>(
      pgx.worker,
      sql`select record_anchor_batch(${j.job}::uuid, ${j.token}::uuid, ${t.cut}::timestamptz, 16, ${t.root},
                 ${JSON.stringify(given)}::jsonb, '{eip155:8453}'::text[]) as id`,
    );
    return r?.id ?? "";
  };
  const mismatch = (p: Promise<unknown>) => expectDbError(p, /anchor_batch_mismatch/);
  /** Each stored confirmation leaf of a batch, and whether it reaches the batch's root. */
  const proofs = async (batch: string) =>
    (
      await x.q<{ sig: string; org: string; i: number; salt: Buffer; path: Buffer; root: Buffer; jws: string }>( // prettier-ignore
        `select l.confirmation_signature_id as sig, l.org_id as org, l.leaf_index as i, l.salt, l.path, b.root,
                anchor_confirmation_jws(s.kid, s.payload, s.signature) as jws
           from confirmation_anchor_leaves l join receipt_anchor_batches b on b.id = l.batch_id
           join confirmation_signatures s on s.id = l.confirmation_signature_id where b.id = $1`,
        [batch],
      )
    ).rows.map((r) => ({ sig: r.sig, org: r.org, ok: rootOf(r.salt, r.jws, r.i, r.path).equals(r.root) })); // prettier-ignore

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
              unnest(array['confirmation_anchor_leaves_proof()', 'anchor_confirmation_jws(text, bytea, bytea)', 'anchor_eligible_leaves()', 'anchor_leaf_guard()']) f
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

  it("a day of the three kinds is one tree: every confirmation's proof reaches its root", async () => {
    const given = [await sign("A", 2), await sign("B", 2)].map((s) => s.id);
    const rest = [await x.signReceipt("A", 2), (await x.signVerification("B", 2)).id];
    const later = await sign("B", 1);
    await sign("A", 0); // today's: waits for tomorrow's cut
    // the fixtures' receipts are open; a signed one has ended, and only those have lists
    await x.raw(async (c) => {
      await c.query("update actions set sandbox = false, execution_status = 'SUCCEEDED'");
      await c.query("update verifications set state = 'done', verdict = 'VERIFIED', decided_at = now()"); // prettier-ignore
    });
    const j = await buildJob();
    const rows = await input(j);
    expect(rows.map((r) => r.signature_id)).toEqual([...given, ...rest].sort());
    const batch = await record(j, treeOf(rows));
    const p = await proofs(batch);
    expect(p.every((r) => r.ok)).toBe(true);
    expect(new Map(p.map((r) => [r.sig, r.org]))).toEqual(new Map([[given[0], x.ten.A.org], [given[1], x.ten.B.org]])); // prettier-ignore
    expect((await slots(batch)).map((s) => s.split(":")[1]).sort()).toEqual(["confirmation", "confirmation", "receipt", "verification"]); // prettier-ignore
    // the batch asks for the packs of the receipts it anchors: A's action, B's action and B's verification
    expect(await x.count("select count(distinct coalesce(action_id, verification_id)) as n from evidence_pack_sign_jobs where status = 'queued'")).toBe(3); // prettier-ignore
    // a day with a confirmation only is a day; one in a batch is not eligible again
    const next = await input(j);
    expect(next.map((r) => [r.kind, r.signature_id])).toEqual([["confirmation", later.id]]);
    expect((await proofs(await record(j, treeOf(next)))).map((r) => r.ok)).toEqual([true]);
    expect(await input(j)).toEqual([]);
  });

  it("a sandbox receipt's confirmation is never due, of an action or of a verification, nor accepted when given", async () => {
    const key = await x.w.key(x.ten.B, { agent: x.ten.B.agent });
    const [boxed, plain] = [await x.signVerification("B", 2, { key }), await x.signVerification("B", 2)]; // prettier-ignore
    const due = [plain.id, (await sign("B", 2)).id, (await sign("B", 2, { verification: plain.verification })).id]; // prettier-ignore
    const [act, ver] = [(await sign("A", 2)).id, (await sign("B", 2, { verification: boxed.verification })).id]; // prettier-ignore
    const sandbox = (on: boolean) =>
      x.raw(async (c) => {
        await c.query("update api_keys set sandbox = $2 where id = $1", [key, on]);
        await c.query("update actions set sandbox = $2 where id = $1", [x.ten.A.action, on]);
      });
    const j = await buildJob();
    const all = await input(j);
    expect(all.map((r) => r.signature_id)).toEqual([...due, act, ver, boxed.id].sort());
    await sandbox(true);
    try {
      const rows = await input(j);
      expect(rows.map((r) => r.signature_id)).toEqual([...due].sort());
      for (const id of [act, ver])
        await mismatch(record(j, treeOf([...rows, ...all.filter((r) => r.signature_id === id)])));
      expect(await leaves()).toBe(0);
      await record(j, treeOf(rows));
      expect(await leaves()).toBe(2);
    } finally {
      await sandbox(false);
    }
  });

  it("the same bytes signed as another kind are another leaf: each JWS has its own header", async () => {
    const same = { payload: Buffer.from('{"same":"bytes"}'), signature: randomBytes(64) };
    await sign("A", 2, same);
    await x.signReceipt("A", 2, same);
    await x.signVerification("A", 2, same);
    const rows = await input(await buildJob());
    const [head] = (rows.find((r) => r.kind === "confirmation")?.jws ?? "").split(".");
    expect(Buffer.from(head ?? "", "base64url").toString()).toBe(`{"alg":"EdDSA","kid":"${x.kid}","typ":"levyrail-confirmation+jws"}`); // prettier-ignore
    const salt = randomBytes(32);
    expect(new Set(rows.map((r) => leafHash(salt, r.jws).toString("hex"))).size).toBe(3);
  });

  it("stores nothing for a confirmation left out, under another kind or another kind's header", async () => {
    const c = (await sign("A", 2)).id;
    await sign("B", 2);
    const v = (await x.signVerification("B", 2)).id;
    const j = await buildJob();
    const rows = await input(j);
    const t = treeOf(rows);
    const as = (id: string, kind?: string) =>
      t.leaves.map((l) => (l.signature_id === id ? { ...l, kind } : l));
    for (const given of [
      t.leaves.filter((l) => l.signature_id !== c),
      as(c),
      as(c, "receipt"),
      as(c, "verification"),
      as(v, "confirmation"),
    ])
      await mismatch(record(j, t, given));
    const typ = (name: string) =>
      Buffer.from(`{"alg":"EdDSA","kid":"${x.kid}","typ":"levyrail-${name}+jws"}`).toString("base64url"); // prettier-ignore
    const wrong = rows.map((r) => (r.signature_id === c ? { ...r, jws: r.jws.replace(/^[^.]+/, typ("verification")) } : r)); // prettier-ignore
    await mismatch(record(j, treeOf(wrong)));
    expect([await leaves(), await x.count("select count(*) as n from receipt_anchor_batches")]).toEqual([0, 0]); // prettier-ignore
    await record(j, t);
    expect(await leaves()).toBe(2);
  });

  it("confirmations count towards the cap", async () => {
    await sign("A", 2);
    await sign("B", 2);
    const j = await buildJob();
    const t = treeOf(await input(j));
    const small = (q: string, values: unknown[]) =>
      expectDbError(
        (async () => {
          const c = await pgx.adminPool.connect();
          try {
            await c.query("begin");
            await c.query("create or replace function anchor_cap() returns integer language sql immutable set search_path = pg_catalog, public, pg_temp as $$ select 1 $$"); // prettier-ignore
            await c.query(q, values);
          } finally {
            await c.query("rollback");
            c.release();
          }
        })(),
        /anchor_batch_too_large/,
      );
    await small("select * from anchor_batch_input($1, $2)", [j.job, j.token]);
    // one leaf given of two that are due: the count is the database's own
    await small("select record_anchor_batch($1, $2, $3, 16, $4, $5, '{eip155:8453}')", [j.job, j.token, t.cut, t.root, JSON.stringify(t.leaves.slice(0, 1))]); // prettier-ignore
  });

  // Last: A is erased for good.
  it("an erasure removes the org's leaves, salts, slots and signatures; the other org's proof still holds", async () => {
    const a = await sign("A", 3);
    const b = await sign("B", 3);
    const j = await buildJob();
    const batch = await record(j, treeOf(await input(j)));
    const late = { a: await sign("A", 2), b: await sign("B", 2) }; // signed before, cut after
    const { rows } = await x.q<{ salt: Buffer }>("select salt from confirmation_anchor_leaves where org_id = $1", [x.ten.A.org]); // prettier-ignore
    const counts = await x.erase("A");
    expect([counts.confirmation_anchor_leaves_deleted, counts.confirmation_signatures_deleted]).toEqual([1, 2]); // prettier-ignore
    expect(await x.count("select count(*) as n from confirmation_anchor_leaves where org_id = $1 or salt = $2", [x.ten.A.org, rows[0]?.salt])).toBe(0); // prettier-ignore
    expect(await slots(batch)).toHaveLength(1);
    expect(await proofs(batch)).toEqual([{ sig: b.id, org: x.ten.B.org, ok: true }]);
    expect((await input(j)).map((r) => r.signature_id)).toEqual([late.b.id]);
    // nothing of an erased org gets a leaf, whoever writes it
    await x.raw((c) =>
      c.query(
        `insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
         values ($1, $2, $3, $4, '{}', sha256('{}'), $5, now() - interval '3 days')`,
        [a.id, x.ten.A.org, a.confirmation, x.kid, randomBytes(64)],
      ),
    );
    expect((await input(j)).map((r) => r.signature_id)).toEqual([late.b.id]);
    await expectDbError(leaf({ org: x.ten.A.org, signature: a.id, confirmation: a.confirmation, batch }, 9), /erased/); // prettier-ignore
  });
});

// REAL POSTGRES: the store of the signed evidence-pack lists and their queue (ADR-034 §4.2, §4.3). Two
// agencies with a client org each. No tenant role writes either table; a list never changes; a replaced
// list gives up its PDF and nothing else; the erasure deletes the erased org's lists only.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the signed lists of an evidence pack (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ep");
  });
  afterAll(async () => {
    await pgx.close();
  });

  type Row = { action?: string; verification?: string; audience?: string; pdf?: string | null };
  const pack = (org: string, r: Row): SQL => sql`
    insert into evidence_packs (id, org_id, action_id, verification_id, audience, manifest, summary_pdf, kid,
                                payload, payload_sha256, signature, signed_at)
    values (gen_random_uuid(), ${org}::uuid, ${r.action ?? null}::uuid, ${r.verification ?? null}::uuid,
            ${r.audience ?? "private"}, '{}', ${r.pdf === undefined ? "%PDF" : r.pdf}::bytea, ${w.kid}, '{}', sha256('{}'),
            decode(repeat('22', 64), 'hex'), '2020-01-01') returning id`;
  const add = async (org: string, r: Row) =>
    (await queryRows<{ id: string }>(pgx.admin, pack(org, r)))[0]?.id ?? "";
  const job = (org: string, r: Row, status = "queued"): SQL => sql`
    insert into evidence_pack_sign_jobs (id, org_id, action_id, verification_id, audience, status, run_after, created_at)
    values (gen_random_uuid(), ${org}::uuid, ${r.action ?? null}::uuid, ${r.verification ?? null}::uuid,
            ${r.audience ?? "private"}, ${status}, now(), now()) returning id`;
  const pdf = async (id: string) =>
    (
      await queryRows<{ p: string | null }>(
        pgx.admin,
        sql`select encode(summary_pdf, 'escape') as p from evidence_packs where id = ${id}::uuid`,
      )
    )[0]?.p;

  it("a session reads its own org's lists, the agency its clients', and no tenant role writes", async () => {
    const [A, B] = await w.clients();
    const [x, y] = [await w.action(A), await w.verification(B)];
    const [a, b] = [await add(A.org, { action: x }), await add(B.org, { verification: y })];
    for (const [org, want] of [
      [A.org, [a]],
      [A.agency, [a]],
      [B.org, [b]],
      [B.agency, [b]],
    ] as const)
      expect(
        await withOrg(pgx.app, org, (tx) =>
          queryRows<{ id: string; fresh: boolean }>(
            tx,
            sql`select id, signed_at > now() - interval '1 minute' as fresh from evidence_packs`,
          ),
        ),
      ).toEqual(want.map((id) => ({ id, fresh: true })));
    for (const db of [pgx.app, pgx.worker])
      for (const q of [
        pack(A.org, { action: x }),
        job(A.org, { action: x }),
        sql`update evidence_packs set summary_pdf = null`,
        sql`delete from evidence_packs`,
        sql`select 1 from evidence_pack_sign_jobs`,
      ])
        await expectDbError(
          withOrg(db, A.org, (tx) => queryRows(tx, q)),
          /permission denied/,
        );
  });

  it("a row names one receipt of its own org, and a public list is an action's", async () => {
    const [A, B] = await w.clients();
    const [x, y] = [await w.action(A), await w.verification(A)];
    for (const make of [pack, job]) {
      for (const r of [{ action: x }, { verification: y }])
        await expectDbError(queryRows(pgx.admin, make(B.org, r)), /organization|same org|cross/i);
      for (const r of [
        {},
        { action: x, verification: y },
        { verification: y, audience: "public" },
        { action: x, audience: "all" },
      ])
        // prettier-ignore
        await expectDbError(
          queryRows(pgx.admin, make(A.org, r)),
          /violates check constraint "evidence_pack/,
        );
    }
    await expectDbError(add(A.org, { action: x, pdf: "" }), /evidence_packs_sizes/);
    await add(A.org, { action: x, pdf: null, audience: "public" });
  });

  it("a list never changes; only a replaced one gives up its PDF", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    const first = await add(A.org, { action: x });
    // another audience, another receipt and a later row of neither do not replace it
    await add(A.org, { action: x, audience: "public" });
    await add(A.org, { action: await w.action(A) });
    const set = (id: string, change: SQL) =>
      queryRows(pgx.admin, sql`update evidence_packs set ${change} where id = ${id}::uuid`);
    const no = /append-only/;
    await expectDbError(set(first, sql`summary_pdf = null`), no);
    const second = await add(A.org, { action: x });
    for (const change of [
      sql`summary_pdf = 'other'`,
      sql`summary_pdf = null, signature = decode(repeat('33', 64), 'hex')`,
      sql`summary_pdf = null, manifest = '[]'`,
      sql`kid = kid`,
    ])
      await expectDbError(set(first, change), no);
    await set(first, sql`summary_pdf = null`);
    expect([await pdf(first), await pdf(second)]).toEqual([null, "%PDF"]);
    await expectDbError(set(second, sql`summary_pdf = null`), no);
    await expectDbError(queryRows(pgx.admin, sql`delete from evidence_packs`), no);
    await expectDbError(queryRows(pgx.admin, sql`truncate evidence_packs`), no);
  });

  it("one queued and one claimed job per receipt and audience, and only the steps of the cycle", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    const [j] = await queryRows<{ id: string }>(pgx.admin, job(A.org, { action: x }));
    await expectDbError(queryRows(pgx.admin, job(A.org, { action: x })), /one_queued/);
    await queryRows(pgx.admin, job(A.org, { action: x, audience: "public" }));
    const step = (id: string | undefined, change: SQL) =>
      queryRows(
        pgx.admin,
        sql`update evidence_pack_sign_jobs set ${change} where id = ${id ?? ""}::uuid`,
      );
    const claim = sql`status = 'claimed', claims = claims + 1, claim_token = gen_random_uuid(), lease_until = now() + interval '1 minute'`;
    const over = sql`lease_until = null, claim_token = null`;
    await step(j?.id, claim);
    const [k] = await queryRows<{ id: string }>(pgx.admin, job(A.org, { action: x }));
    await expectDbError(step(k?.id, claim), /one_claimed/);
    await step(k?.id, sql`run_after = now()`);
    await expectDbError(step(k?.id, sql`status = 'done'`), /not a step/);
    await expectDbError(step(k?.id, sql`audience = 'public'`), /keeps its receipt/);
    await expectDbError(step(j?.id, sql`status = 'done', ${over}`), /only once its list is signed/);
    await add(A.org, { action: x, audience: "public" });
    await expectDbError(step(j?.id, sql`status = 'done', ${over}`), /only once its list is signed/);
    await add(A.org, { action: x });
    await step(j?.id, sql`status = 'done', ${over}`);
    await expectDbError(step(j?.id, claim), /final/);
    await expectDbError(
      queryRows(pgx.admin, sql`delete from evidence_pack_sign_jobs`),
      /never deleted/,
    );
    await expectDbError(
      queryRows(pgx.admin, job(A.org, { action: x, audience: "private_withheld" }, "cancelled")),
      /new job is queued/,
    );
  });

  it("the erasure deletes the org's lists only, and none is stored for it afterwards", async () => {
    const [A, B] = await w.clients();
    const make = async (t: Client) => {
      const x = await w.action(t);
      return { x, id: await add(t.org, { action: x }) };
    };
    const [a, b] = [await make(A), await make(B)];
    const erasing = (q: SQL) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local levyrail.erasure = 'on'`);
        await queryRows(tx, q);
      });
    // the erasure's switch alone, with the org not marked, deletes nothing
    await expectDbError(erasing(sql`delete from evidence_packs`), /append-only/);
    await w.markErased(A.org);
    const n = await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local levyrail.erasure = 'on'`);
      return queryRows<{ n: number }>(
        tx,
        sql`select (confirmation_erase(array[${A.org}::uuid])->>'evidence_packs_deleted')::int as n`,
      );
    });
    expect(n).toEqual([{ n: 1 }]);
    expect([await pdf(a.id), await pdf(b.id)]).toEqual([undefined, "%PDF"]);
    await expectDbError(add(A.org, { action: a.x }), /erased/);
  });
});

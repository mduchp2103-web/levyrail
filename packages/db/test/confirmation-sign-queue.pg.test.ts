// REAL POSTGRES: the store of a confirmation's signature and the queue that has it signed (ADR-034 §3.3).
// Two agencies with a client org each. One job is queued with each row, in its transaction; only a live
// claim holds a job; no tenant role writes any of it. The builder and the writer come with the next migration.
import { randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConfirmationReceiptKind, confirmReceiptAsAgency, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the queue of a confirmation's signature (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cq");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const agency = async (
    t: Client,
    user: string,
    kind: ConfirmationReceiptKind,
    x: string,
    withdraws: string | null = null,
  ) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, {
        userId: user,
        kind,
        receiptId: x,
        withdraws,
      }),
    );
    if (r.outcome !== "recorded") throw new Error(r.outcome);
    return r.confirmationId;
  };
  const jobs = (confirmation: string) =>
    queryRows<{ id: string; org_id: string; status: string; lapses: number }>(
      pgx.admin,
      sql`select id, org_id, status, lapses from confirmation_sign_jobs where confirmation_id = ${confirmation}::uuid`,
    );
  /** Claims the job of this row only: the other due jobs are put off meanwhile. */
  const claim = async (confirmation: string) => {
    const others = (by: SQL) =>
      w.raw(sql`update confirmation_sign_jobs set run_after = run_after + ${by}
                 where status = 'queued' and confirmation_id <> ${confirmation}::uuid`);
    await others(sql`interval '7 days'`);
    const got = await queryRows<{ job: string; token: string; confirmation: string }>(
      pgx.worker,
      sql`select job_id as job, claim_token as token, confirmation_id as confirmation
            from claim_confirmation_sign_job(100, 60)`,
    );
    await others(sql`interval '-7 days'`);
    expect(got.filter((x) => x.confirmation !== confirmation)).toEqual([]);
    return got[0] ?? null;
  };
  const claimed = async (confirmation: string) => {
    const j = await claim(confirmation);
    if (j === null) throw new Error("no job to claim");
    return j;
  };
  const release = async (j: { job: string; token: string }, s = 1) =>
    (
      await queryRows<{ r: boolean }>(
        pgx.worker,
        sql`select release_confirmation_sign_job(${j.job}::uuid, ${j.token}::uuid, ${s}::integer) as r`,
      )
    )[0]?.r;
  const agencies = async () => {
    const [A, B] = await w.clients();
    return { A, B, a: await w.agent(A), b: await w.agent(B) };
  };

  it("each confirmation and withdrawal queues one job, in its transaction, in its own org", async () => {
    const { A, B, a, b } = await agencies();
    for (const [t, user] of [
      [A, a],
      [B, b],
    ] as const) {
      const x = await w.verification(t);
      const c = await agency(t, user, "verification", x);
      const back = await agency(t, user, "verification", x, c);
      for (const id of [c, back])
        expect(await jobs(id)).toMatchObject([{ org_id: t.org, status: "queued", lapses: 0 }]);
    }
    const x = await w.verification(A);
    let id = "";
    await expect(
      withOrg(pgx.app, A.org, async (tx) => {
        const r = await confirmReceiptAsAgency(tx, {
          userId: a,
          kind: "verification",
          receiptId: x,
          withdraws: null,
        });
        id = r.outcome === "recorded" ? r.confirmationId : "";
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(id).not.toBe("");
    expect(await jobs(id)).toEqual([]);
  });

  it("only the live claim gives a job back; a lease that ran out is a lapse, and the tenth ends the job", async () => {
    const { A, a } = await agencies();
    const id = await agency(A, a, "verification", await w.verification(A));
    const j = await claimed(id);
    expect(await release({ ...j, token: randomUUID() })).toBe(false);
    expect(await release({ ...j, job: randomUUID() })).toBe(false);
    expect(await release(j, 3600)).toBe(true);
    expect(await claim(id)).toBeNull();
    await w.raw(
      sql`update confirmation_sign_jobs set run_after = now() where confirmation_id = ${id}::uuid`,
    );
    const k = await claimed(id);
    expect(k.token).not.toBe(j.token);
    expect(await release(j)).toBe(false);
    await w.raw(
      sql`update confirmation_sign_jobs set lease_until = now() - interval '1 second' where id = ${k.job}::uuid`,
    );
    expect(await release(k)).toBe(false);
    const l = await claimed(id);
    expect(await jobs(id)).toMatchObject([{ status: "claimed", lapses: 1 }]);
    await w.raw(
      sql`update confirmation_sign_jobs set lease_until = now() - interval '1 second', lapses = 9, claims = 12 where id = ${l.job}::uuid`,
    );
    expect(await claim(id)).toBeNull();
    expect(await jobs(id)).toMatchObject([{ status: "cancelled", lapses: 10 }]);
  });

  it("a job of an erased org is cancelled, never handed out; the other org's is", async () => {
    const { A, B, a, b } = await agencies();
    const mine = await agency(A, a, "verification", await w.verification(A));
    const theirs = await agency(B, b, "verification", await w.verification(B));
    await w.markErased(A.org);
    expect(await claim(mine)).toBeNull();
    expect(await jobs(mine)).toMatchObject([{ status: "cancelled" }]);
    expect(await claim(theirs)).not.toBeNull();
  });

  it("no tenant role writes a signature or touches the queue; the store is append-only", async () => {
    const { A, B, a } = await agencies();
    const id = await agency(A, a, "verification", await w.verification(A));
    const j = await claimed(id);
    const row = (
      org: string,
    ) => sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
      values (gen_random_uuid(), ${org}::uuid, ${id}::uuid, ${w.kid}, '\\x7b7d', sha256('\\x7b7d'), decode(repeat('22', 64), 'hex'))`;
    for (const db of [pgx.app, pgx.worker]) {
      const run = (q: SQL) => withOrg(db, A.org, (tx) => queryRows(tx, q));
      await expectDbError(run(row(A.org)), /permission denied/);
      await expectDbError(run(sql`select 1 from confirmation_sign_jobs`), /permission denied/);
    }
    for (const q of [
      sql`select * from claim_confirmation_sign_job(1, 60)`,
      sql`select release_confirmation_sign_job(${j.job}::uuid, ${j.token}::uuid, 1)`,
    ])
      await expectDbError(queryRows(pgx.app, q), /permission denied/);
    await expectDbError(queryRows(pgx.admin, row(B.org)), /organization|same org|cross/i);
    // a row with no open job, so that nothing but the tenant check can refuse this one
    const done = await agency(A, a, "verification", await w.verification(A));
    await w.raw(sql`delete from confirmation_sign_jobs where confirmation_id = ${done}::uuid`);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`insert into confirmation_sign_jobs (id, org_id, confirmation_id, run_after, created_at)
            values (gen_random_uuid(), ${B.org}::uuid, ${done}::uuid, now(), now())`,
      ),
      /organization|same org|cross/i,
    );
    await queryRows(pgx.admin, row(A.org));
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update confirmation_signatures set kid = kid where confirmation_id = ${id}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(queryRows(pgx.admin, sql`truncate confirmation_signatures`), /append-only/);
    await expectDbError(
      queryRows(pgx.admin, sql`delete from confirmation_sign_jobs`),
      /never deleted/,
    );
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update confirmation_sign_jobs set confirmation_id = gen_random_uuid() where id = ${j.job}::uuid`,
      ),
      /keeps its confirmation/,
    );
  });
});

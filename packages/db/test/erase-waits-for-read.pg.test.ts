// F16-1 (ADR-010 §2.4 point 2: "any unfinished job of any kind"): an erasure waits for a verify-only
// read that is queued or under way, as it waits for an action's job. Before, the read's result was
// stored in the erased account: a verdict, and the found object's key in clear. Two accounts.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

describePg("an erasure and a verify-only read (F16-1, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "erase-read");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The person of the org's one user. */
  const holder = async (t: Org) => {
    const [row] = await queryRows<{ person: string }>(pgx.admin, sql`select person_id as person from users where id = ${t.user}::uuid`); // prettier-ignore
    return row?.person ?? "";
  };
  const lock = (t: Org) =>
    pgx.admin.execute(sql`select * from lock_account(${t.org}::uuid, 'operator one', 'request')`);
  const erase = (person: string, dry = false) =>
    pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request', $2)", [person, dry]); // prettier-ignore
  const record = (job: { job_id: string; claim_token: string }) =>
    pgx.worker.execute(sql`select * from record_verification_read(${job.job_id}::uuid, ${job.claim_token}::uuid,
      '[{"check":"connector_read","result":"unknown","code":"no_access","evidence":{},"checked_at":"2026-12-06T10:00:00Z"}]'::jsonb,
      'UNVERIFIABLE', 'no_access', null, null, null)`); // prettier-ignore
  const REFUSED = /erase_account: refused_active_actions/;

  it("waits for a queued read and for a claimed one, dry or not, and goes on when it has ended", async () => {
    const [a, b] = await w.pair();
    const person = await holder(a);
    const mine = await w.create(a);
    const other = await w.create(b);
    await lock(a);
    await expectDbError(erase(person), REFUSED);
    await expectDbError(erase(person, true), REFUSED);
    const jobs = await w.claim();
    const job = jobs.find((j) => j.verification_id === mine.id);
    if (job === undefined) throw new Error("not claimed");
    await expectDbError(erase(person), REFUSED);
    // Nothing was changed by the refusals, and the read ends as for any account.
    expect((await w.verification(mine.id))?.["payload"]).not.toBeNull();
    await record(job);
    // The other account's read is still under way: it holds up nobody else's erasure.
    await erase(person);
    expect(await w.verification(mine.id)).toMatchObject({ state: "done", verdict: "UNVERIFIABLE" });
    expect((await w.verification(other.id))?.["state"]).toBe("reading");
    expect(await queryRows(pgx.admin, sql`select org_id from org_content_erasures`)).toEqual([{ org_id: a.org }]); // prettier-ignore
  });

  it("does not wait for a read that has ended, or for its signature", async () => {
    const [a] = await w.pair();
    const person = await holder(a);
    const mine = await w.create(a);
    const job = (await w.claim()).find((j) => j.verification_id === mine.id);
    if (job === undefined) throw new Error("not claimed");
    await record(job);
    const open = await queryRows(pgx.admin, sql`select status from verification_sign_jobs where verification_id = ${mine.id}::uuid`); // prettier-ignore
    expect(open).toEqual([{ status: "queued" }]);
    await lock(a);
    await erase(person);
    expect(await queryRows(pgx.admin, sql`select 1 as erased from org_content_erasures where org_id = ${a.org}::uuid`)).toHaveLength(1); // prettier-ignore
  });
});

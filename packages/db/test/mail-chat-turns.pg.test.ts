// R7-9: the queues of chat messages, of edits of a sent prompt and of clients' confirmation mails are shared
// by every org. One org's many rows do not hold back the one another org waits for. Real Postgres.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("the turns of the orgs in the mail and chat queues (R7-9, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs: string[] = [];
  /** A row set by hand: the guards and the reference checks are off. */
  const raw = (q: SQL) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  beforeAll(async () => {
    pgx = await freshPostgres();
    for (let i = 0; i < 7; i++) orgs.push(await createOrg(pgx.admin, `turn-${String(i)}`));
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    for (const t of [
      "chat_prompt_edits",
      "chat_deliveries",
      "confirmation_request_mails",
      "confirmation_requests",
    ])
      // prettier-ignore
      await raw(sql`delete from ${sql.identifier(t)}`);
  });

  /** `n` due rows of one org, the first `ago` seconds old, then one each second. */
  type Fill = (org: number, n: number, ago: number) => Promise<unknown>;
  // Nothing may go out for these rows (the org has no destination, no request), so a claim ends each it
  // takes: which ones it took, in which order, is what the queue decides.
  const deliveries: Fill = (o, n, ago) =>
    raw(sql`insert into chat_deliveries (id, org_id, kind, channel, destination, source_id, status, attempt,
        created_at, expires_at, next_attempt_at)
      select gen_random_uuid(), ${orgs[o]}::uuid, 'anomaly_alert', 'email', 'a@example.test', gen_random_uuid(), 'pending', 0,
             now(), now() + interval '1 day', now() - make_interval(secs => ${ago} - i)
        from generate_series(0, ${n - 1}) i`); // prettier-ignore
  const edits: Fill = (o, n, ago) =>
    raw(sql`insert into chat_prompt_edits (id, org_id, delivery_id, action_id, status, attempt, next_attempt_at, created_at)
      select gen_random_uuid(), ${orgs[o]}::uuid, gen_random_uuid(), gen_random_uuid(), 'pending', 0,
             now() - make_interval(secs => ${ago} - i), now() from generate_series(0, ${n - 1}) i`); // prettier-ignore

  const QUEUES = [
    { table: "chat_deliveries", fill: deliveries, claim: (n: number) => sql`select * from claim_chat_deliveries(${n}::integer)` }, // prettier-ignore
    { table: "chat_prompt_edits", fill: edits, claim: (n: number) => sql`select * from claim_chat_prompt_edits(${n}::integer)` }, // prettier-ignore
  ];
  for (const q of QUEUES) {
    const table = sql.identifier(q.table);
    /** One pass of the worker: the orgs whose rows it took. */
    const pass = async (n = 5) => {
      await queryRows(pgx.app, q.claim(n));
      const got = await queryRows<{ org: string }>(pgx.admin, sql`select org_id as org from ${table} where status <> 'pending'`); // prettier-ignore
      await raw(sql`delete from ${table} where status <> 'pending'`);
      return got.map((r) => orgs.indexOf(r.org));
    };

    it(`${q.table}: an org with one row is served in the next pass, whatever another has queued`, async () => {
      await q.fill(0, 300, 9_000);
      await q.fill(1, 1, 1);
      const got = await pass();
      expect(got).toHaveLength(5);
      expect(got.filter((o) => o === 1)).toHaveLength(1);
    });

    it(`${q.table}: more waiting orgs than places, and none waits until the others are done`, async () => {
      for (let i = 0; i < 6; i++) await q.fill(i, 300, 9_000 + i);
      await q.fill(6, 1, 1);
      let passes = 1;
      while (passes < 40 && !(await pass()).includes(6)) passes++;
      // five of seven are drawn in each pass: 40 without it have a chance of 1 in 10^21
      expect(passes).toBeLessThan(40);
    });

    it(`${q.table}: within an org the oldest is first, one put off is left, and no row is taken twice`, async () => {
      await q.fill(0, 12, 9_000);
      await q.fill(1, 2, -3_600);
      expect(await pass()).toEqual([0, 0, 0, 0, 0]);
      const [left] = await queryRows<{ age: number }>(pgx.admin, sql`select extract(epoch from now() - min(next_attempt_at))::int as age from ${table}`); // prettier-ignore
      expect(left?.age).toBeLessThan(8_996); // the five oldest are gone
      const both = await Promise.all([1, 2].map(() => queryRows(pgx.app, q.claim(4))));
      expect(both).toHaveLength(2);
      const [n] = await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from ${table} where status = 'pending' and next_attempt_at <= now()`); // prettier-ignore
      expect(n?.n).toBe(0); // 7 were left, and two workers at once have 8 places
    });
  }

  /** `n` due mails; the request of each is closed, so a claim ends the mail it takes and sends nothing. */
  const mails = (o: number, n: number, ago: number) =>
    raw(sql`with r as (insert into confirmation_requests (id, org_id, action_id, receipt_version, requested_by_user_id,
          email_checked_at, status, created_at, expires_at, closed_at)
        select gen_random_uuid(), ${orgs[o]}::uuid, gen_random_uuid(), 1, gen_random_uuid(), now(), 'voided',
               now() - make_interval(secs => ${ago} - i), now() + interval '1 day', now()
          from generate_series(0, ${n - 1}) i returning id, org_id, created_at)
      insert into confirmation_request_mails (request_id, org_id, next_attempt_at) select id, org_id, created_at from r`); // prettier-ignore
  /** What the next claim would take, marked as sent now. */
  const nextMail = async () => {
    await queryRows(pgx.worker, sql`select * from claim_confirmation_mail(${"a".repeat(64)})`);
    const [m] = await queryRows<{ org: string }>(pgx.admin, sql`select org_id as org from confirmation_request_mails where status = 'failed' and attempt = 0`); // prettier-ignore
    await raw(sql`update confirmation_request_mails set status = 'sent', attempt = 1, claimed_at = clock_timestamp()
      where status = 'failed' and attempt = 0`); // prettier-ignore
    return orgs.indexOf(m?.org ?? "");
  };

  it("confirmation mails: the orgs come round one after another, whoever is oldest", async () => {
    await mails(0, 50, 9_000);
    await mails(1, 50, 8_000);
    await mails(2, 1, 1);
    const got: number[] = [];
    for (let i = 0; i < 7; i++) got.push(await nextMail());
    expect(got).toEqual([0, 1, 2, 0, 1, 0, 1]);
  });

  it("confirmation mails: a claim beside 20,000 that wait takes no time of each of them", async () => {
    await mails(0, 20_000, 30_000);
    await mails(1, 1, 1);
    const start = performance.now();
    expect([await nextMail(), await nextMail()]).toEqual([0, 1]);
    expect(performance.now() - start).toBeLessThan(5_000); // was minutes: the turn was read again for each mail
  });

  it("confirmation mails: one that waits for another try was a turn too", async () => {
    await mails(0, 2, 9_000);
    await mails(1, 1, 1);
    await raw(sql`update confirmation_request_mails set status = 'retry', attempt = 1, claimed_at = now(),
      next_attempt_at = now() + interval '1 hour' where next_attempt_at = (select min(next_attempt_at) from confirmation_request_mails)`); // prettier-ignore
    expect([await nextMail(), await nextMail(), await nextMail()]).toEqual([1, 0, -1]);
  });

  it("confirmation mails: an org whose every mail must be tried again leaves the others their turn", async () => {
    await mails(0, 12, 9_000);
    await mails(1, 3, 10);
    const got: number[] = [];
    for (let i = 0; i < 8; i++) {
      got.push(await nextMail());
      // the provider puts each mail of the first org off; those of the other are sent
      await raw(sql`update confirmation_request_mails set status = 'retry', finished_at = null, next_attempt_at = now() + interval '1 minute'
        where status = 'sent' and org_id = ${orgs[0]}::uuid`); // prettier-ignore
    }
    expect(got).toEqual([0, 1, 0, 1, 0, 1, 0, 0]);
  });
});

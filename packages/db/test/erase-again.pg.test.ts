// REAL POSTGRES. ADR-010 §2.8 point 4: an erasure that is asked for again cleans what was written after
// the first one, in the orgs that one marked and in no other. Two accounts, both erased; the second
// one's late rows wait for its own second run.
import { randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hex } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

interface Account {
  readonly word: string;
  readonly org: string;
  readonly user: string;
  readonly person: string;
}

describePg("an erasure asked for again (real Postgres)", () => {
  let pgx: FreshPostgres;
  let A: Account;
  let B: Account;

  const run = (q: SQL) => pgx.admin.execute(q);
  const account = async (word: string): Promise<Account> => {
    const org = await createOrg(pgx.admin, word);
    const [user, person] = [randomUUID(), randomUUID()];
    await run(
      sql`insert into people (id, email) values (${person}::uuid, ${`${word}@example.test`})`,
    );
    await run(sql`insert into users (id, org_id, display_name, person_id)
      values (${user}::uuid, ${org}::uuid, 'Owner', ${person}::uuid)`);
    await run(sql`select * from set_account_lock(${org}::uuid, 'on', 'ops', 'erasure')`);
    return { word, org, user, person };
  };
  /** Rows of a release without today's write guards: the triggers are off. */
  const late = (a: Account) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const mail = `late-${a.word}@example.test`;
      await tx.execute(sql`insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at)
        values (gen_random_uuid(), ${a.org}::uuid, ${a.user}::uuid, ${mail}, ${hex(mail)}, now(), now() + interval '1 hour')`);
      await tx.execute(sql`insert into report_branding (org_id, display_name, footer_text, updated_at, updated_by)
        values (${a.org}::uuid, ${mail}, ${mail}, now(), ${a.user}::uuid)`);
      await tx.execute(sql`insert into policies (id, org_id, version, document, document_hash, created_by_user_id)
        values (gen_random_uuid(), ${a.org}::uuid, 7, ${JSON.stringify({ note: mail })}::jsonb, ${hex(mail)}, ${a.user}::uuid)`);
    });
  const erase = async (a: Account, dry: boolean): Promise<Record<string, number>> => {
    const r = await pgx.adminPool.query<{ class: string; rows: string }>(
      "select class, rows from erase_account($1::uuid, 'operator two', 'asked again', $2)",
      [a.person, dry],
    );
    return Object.fromEntries(r.rows.map((x) => [x.class, Number(x.rows)]));
  };
  /** The rows of every table that name `word` anywhere. */
  const mentions = async (word: string) => {
    const t = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select relname as t from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1`,
    );
    const out: Record<string, number> = {};
    for (const { t: name } of t) {
      const [r] = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from ${sql.identifier(name)} r where to_jsonb(r)::text like ${`%${word}%`}`,
      );
      if (r !== undefined && r.n > 0) out[name] = r.n;
    }
    return out;
  };
  const requests = (a: Account) =>
    queryRows<{ requested_by: string; email_sha256: string; org_ids: string[]; counts: unknown }>(
      pgx.admin,
      sql`select requested_by, email_sha256, org_ids, counts from erasure_requests
           where person_id = ${a.person}::uuid order by created_at`,
    );
  const marks = (a: Account) =>
    queryRows<Record<string, string>>(
      pgx.admin,
      sql`select p.deleted_at::text as gone, p.email, m.erased_at::text as marked, m.erasure_request_id::text as request
            from people p, org_content_erasures m where p.id = ${a.person}::uuid and m.org_id = ${a.org}::uuid`,
    );

  let first: Record<string, number>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    [A, B] = [await account("again-a"), await account("again-b")];
    first = await erase(A, false);
    await erase(B, false);
    expect(await mentions("again-")).toEqual({});
  });
  afterAll(async () => {
    await pgx.close();
  });

  const cleaned = {
    "again:email_checks_deleted": 1,
    "again:report_branding_deleted": 1,
    "again:content:policies": 1,
  };

  it("with nothing new it gives the first counts and writes nothing", async () => {
    const before = [await marks(A), await requests(A)];
    expect(await erase(A, false)).toEqual(first);
    expect([await marks(A), await requests(A)]).toEqual(before);
  });

  it("the dry run counts the late rows and changes nothing", async () => {
    await late(A);
    await late(B);
    const before = await mentions("late-again-");
    expect(before).toEqual({ email_checks: 2, policies: 2, report_branding: 2 });
    expect(await erase(A, true)).toEqual({ ...first, ...cleaned });
    expect(await mentions("late-again-")).toEqual(before);
    expect(await requests(A)).toHaveLength(1);
  });

  it("the run cleans them, records who asked, and leaves the first erasure and the other org as they are", async () => {
    const [mark, [one], other] = [await marks(A), await requests(A), await marks(B)];
    expect(await erase(A, false)).toEqual({ ...first, ...cleaned });
    expect(await mentions("late-again-a")).toEqual({});
    expect(await mentions("late-again-b")).toEqual({
      email_checks: 1,
      policies: 1,
      report_branding: 1,
    });
    const all = await requests(A);
    expect(all).toEqual([
      one,
      {
        requested_by: "operator two",
        email_sha256: one?.email_sha256,
        org_ids: [A.org],
        counts: Object.fromEntries(Object.entries(cleaned).map(([k, n]) => [k.slice(6), n])),
      },
    ]);
    expect(await marks(A)).toEqual(mark);
    expect(await marks(B)).toEqual(other);
    // a third run has nothing to do
    expect(await erase(A, false)).toEqual(first);
    expect(await requests(A)).toHaveLength(2);
  });

  it("a legal hold that came since refuses it, and nothing is cleaned", async () => {
    await run(sql`with k as (insert into pii_subject_keys (id, org_id, subject_ref, wrapped_dek, kek_id)
        values (gen_random_uuid(), ${B.org}::uuid, 'party:1', '\\x0102'::bytea, 'kek-1') returning id)
      insert into legal_holds (id, org_id, subject_key_id, reason, held_from)
      select gen_random_uuid(), ${B.org}::uuid, k.id, 'a court asks', now() - interval '1 minute' from k`);
    await expectDbError(erase(B, false), /refused_legal_hold/);
    expect(await mentions("late-again-b")).toEqual({
      email_checks: 1,
      policies: 1,
      report_branding: 1,
    });
  });
});

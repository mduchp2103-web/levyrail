// REAL POSTGRES: the daily verification limit is required (#2032, C4's SF1 on #2056). 0159
// revokes 0153's 17-argument create_verification from levyrail_app: the API role can create only
// through 0158's counted signature, so a create without a limit is refused, never uncounted.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { H, type Org, verificationWorld } from "./verification-fixtures.js";

const SIG17 =
  "create_verification(uuid, uuid, uuid, uuid, uuid, text, text, uuid, text, timestamp with time zone, text, text, jsonb, text, text, text, jsonb)";
const SIG18 = `${SIG17.slice(0, -1)}, integer)`;
/** pg_proc's regprocedure text has no space after a comma: compare without spaces. */
const bare = (sig: string) => sig.replaceAll(", ", ",");

describePg("the daily verification limit is required (0159, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vl");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** One create as the API role in `o`'s session, with or without the limit (the 17 or 18 arguments). */
  const create = (o: Org, limit: number | null) =>
    withOrg(pgx.app, o.org, (tx) =>
      tx.execute(sql`select * from create_verification(gen_random_uuid(), ${o.org}::uuid, ${o.agent}::uuid,
        ${o.keys[0]}::uuid, null, 'notion.create_page', 'notion', ${o.notion}::uuid, 'obj-1',
        now() - interval '1 minute', 'lite', 'sync', null, ${`k-${randomUUID()}`}, ${H}, ${H}, '{}'::jsonb
        ${limit === null ? sql`` : sql`, ${limit}::integer`})`),
    );
  const stored = async (o: Org) =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from verifications where org_id = ${o.org}::uuid`,
      )
    )[0]?.n;
  const counted = async (o: Org) =>
    (
      await queryRows<{ n: number | null }>(
        pgx.admin,
        sql`select max(verifications) as n from org_daily_usage where org_id = ${o.org}::uuid`,
      )
    )[0]?.n ?? 0;

  it("grants: levyrail_app executes the counted signature only; the 17-argument one is the owner's", async () => {
    const rows = await queryRows<{ sig: string; app: boolean; worker: boolean; other: boolean }>(
      pgx.admin,
      sql`select p.oid::regprocedure::text as sig, has_function_privilege('levyrail_app', p.oid, 'EXECUTE') as app,
                 has_function_privilege('levyrail_worker', p.oid, 'EXECUTE') as worker,
                 has_function_privilege('levyrail_auth', p.oid, 'EXECUTE')
                   or has_function_privilege('levyrail_ops', p.oid, 'EXECUTE') as other
            from pg_proc p where p.proname = 'create_verification' order by 1`,
    );
    // levyrail_worker is a member of levyrail_app (0107) and has exactly the app's right; no other
    // service role runs either signature: a stray grant later is a red here
    expect(rows).toEqual([
      { sig: bare(SIG17), app: false, worker: false, other: false },
      { sig: bare(SIG18), app: true, worker: true, other: false },
    ]);
  });

  it("without a limit the API role is refused in either org and nothing is stored or counted; with one it creates and counts", async () => {
    const [a, b] = await w.pair();
    for (const o of [a, b]) {
      await expectDbError(create(o, null), /permission denied for function create_verification/);
      expect(await stored(o)).toBe("0");
      expect(await counted(o)).toBe(0);
      await create(o, 20);
      expect(await stored(o)).toBe("1");
      expect(await counted(o)).toBe(1);
    }
  });
});

// REAL POSTGRES: the daily verification quota, migration 0158 (ADR-032 §3.8, #1917). A new
// verification takes one unit of its org's row of today in the transaction of the create; a replay
// neither counts nor is refused; over the limit the create is refused `quota_exceeded` (LRV05) and
// nothing is stored. Two orgs, and an agency with a client org: each counts in its own row.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CreateVerificationInput,
  VerificationDbError,
  VerificationQuotaExceeded,
  VerificationRefused,
  createVerification,
  uuidv7,
  verificationsUsedToday,
  withOrg,
} from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { H, type Org, verificationWorld } from "./verification-fixtures.js";

describePg("the daily verification quota (0158, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vq");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const input = (o: Org, maxPerDay: number, over: Partial<CreateVerificationInput> = {}) => ({
    id: uuidv7(),
    orgId: o.org,
    agentId: o.agent,
    apiKeyId: o.keys[0],
    userId: null,
    type: "notion.create_page",
    provider: "notion",
    accountId: o.notion,
    objectId: "obj-1",
    since: new Date(Date.now() - 60_000),
    tier: "lite",
    wait: "sync",
    external: { source: "n8n" },
    idempotencyKey: `k-${randomUUID()}`,
    requestSha256: H,
    expectedSha256: H,
    payload: { title: "Launch notes" },
    maxPerDay,
    ...over,
  });
  /** The create in the session of `session` (the credential's org): "stored", "replay" or why not. */
  const create = (session: string, i: CreateVerificationInput) =>
    withOrg(pgx.app, session, (tx) => createVerification(tx, i)).then(
      (r) => (r.replayed ? "replay" : "stored"),
      (e: unknown) =>
        e instanceof VerificationRefused || e instanceof VerificationQuotaExceeded
          ? e.refusal
          : e instanceof VerificationDbError
            ? `db:${String(e.code)}`
            : e,
    );
  /** The org's counter of the database's UTC day (0 without a row). */
  const used = async (org: string) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select coalesce((select verifications from org_daily_usage where org_id = ${org}::uuid
              and day = (clock_timestamp() at time zone 'UTC')::date), 0)::int as n`,
      )
    )[0]?.n;
  /** What the org has stored: verifications, their events and their jobs. */
  const stored = async (org: string) =>
    (
      await queryRows<{ v: number; e: number; j: number }>(
        pgx.admin,
        sql`select (select count(*) from verifications where org_id = ${org}::uuid)::int as v,
                   (select count(*) from verification_events where org_id = ${org}::uuid)::int as e,
                   (select count(*) from verification_jobs where org_id = ${org}::uuid)::int as j`,
      )
    )[0];
  const usedToday = (session: string) =>
    withOrg(pgx.app, session, (tx) => verificationsUsedToday(tx));

  it("a new create counts one; a replay counts nothing and is not refused at the limit", async () => {
    const [a] = await w.pair();
    const first = input(a, 1);
    expect(await create(a.org, first)).toBe("stored");
    expect(await used(a.org)).toBe(1);
    // the same key and body again, now at the limit: the first id, no unit
    expect(await create(a.org, { ...first, id: uuidv7() })).toBe("replay");
    expect(await used(a.org)).toBe(1);
    // a replay with a lower limit, even 0, is still answered
    expect(await create(a.org, { ...first, id: uuidv7(), maxPerDay: 0 })).toBe("replay");
    expect(await used(a.org)).toBe(1);
    expect(await stored(a.org)).toEqual({ v: 1, e: 1, j: 1 });
    const today = await usedToday(a.org);
    expect(today.used).toBe(1);
    const [db] = await queryRows<{ r: Date }>(
      pgx.admin,
      sql`select (date_trunc('day', clock_timestamp() at time zone 'UTC') + interval '1 day')
                 at time zone 'UTC' as r`,
    );
    expect(today.resetsAt.toISOString()).toBe(new Date(db?.r ?? 0).toISOString());
  });

  it("at the limit N the N+1th new create is refused quota_exceeded and stores nothing", async () => {
    const [a] = await w.pair();
    for (let k = 0; k < 3; k++) expect(await create(a.org, input(a, 3))).toBe("stored");
    expect(await stored(a.org)).toEqual({ v: 3, e: 3, j: 3 });
    const over = input(a, 3);
    expect(await create(a.org, over)).toBe("quota_exceeded");
    expect(await used(a.org)).toBe(3);
    expect(await stored(a.org)).toEqual({ v: 3, e: 3, j: 3 });
    const [row] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from verifications where id = ${over.id}::uuid
            or idempotency_key = ${over.idempotencyKey}`,
    );
    expect(row?.n).toBe(0);
    // a higher limit lets the same request through: it was not stored as a replay
    expect(await create(a.org, { ...over, maxPerDay: 4 })).toBe("stored");
    expect(await used(a.org)).toBe(4);
  });

  it("a refused create (another refusal) takes no unit", async () => {
    const [a] = await w.pair();
    const old = new Date(Date.now() - 8 * 86_400_000);
    expect(await create(a.org, input(a, 5, { since: old }))).toBe("invalid_since");
    expect(await used(a.org)).toBe(0);
  });

  it("two orgs count apart: A at its limit, B still creates", async () => {
    const [a, b] = await w.pair();
    expect(await create(a.org, input(a, 1))).toBe("stored");
    expect(await create(a.org, input(a, 1))).toBe("quota_exceeded");
    expect(await create(b.org, input(b, 1))).toBe("stored");
    expect(await used(a.org)).toBe(1);
    expect(await used(b.org)).toBe(1);
    expect(await create(b.org, input(b, 1))).toBe("quota_exceeded");
    expect(await stored(a.org)).toEqual({ v: 1, e: 1, j: 1 });
    expect(await stored(b.org)).toEqual({ v: 1, e: 1, j: 1 });
    expect((await usedToday(a.org)).used).toBe(1);
    expect((await usedToday(b.org)).used).toBe(1);
  });

  it("a client org counts in its own row, never its agency's", async () => {
    const [agency, client] = await w.pair();
    await queryRows(
      pgx.admin,
      sql`update organizations set parent_org_id = ${agency.org}::uuid where id = ${client.org}::uuid`,
    );
    expect(await create(client.org, input(client, 2))).toBe("stored");
    // the agency's session creating the client's verification: the client's row again
    expect(await create(agency.org, input(client, 2))).toBe("stored");
    expect(await used(client.org)).toBe(2);
    expect(await used(agency.org)).toBe(0);
    // the client is full; the agency's own row is not
    expect(await create(agency.org, input(client, 2))).toBe("quota_exceeded");
    expect(await create(agency.org, input(agency, 2))).toBe("stored");
    expect(await used(agency.org)).toBe(1);
    expect(await used(client.org)).toBe(2);
    // the read shows the session's own row only, though RLS shows the agency its client's
    expect((await usedToday(agency.org)).used).toBe(1);
    expect((await usedToday(client.org)).used).toBe(2);
  });

  it("limit 0 refuses the first create and stores nothing", async () => {
    const [a] = await w.pair();
    expect(await create(a.org, input(a, 0))).toBe("quota_exceeded");
    expect(await used(a.org)).toBe(0);
    expect(await stored(a.org)).toEqual({ v: 0, e: 0, j: 0 });
  });

  it("an invalid limit is refused (22023) and stores nothing; 1 000 000 is accepted", async () => {
    const [a] = await w.pair();
    expect(await create(a.org, input(a, -1))).toBe("db:22023");
    expect(await create(a.org, input(a, 1_000_001))).toBe("db:22023");
    const nullLimit = await withOrg(pgx.app, a.org, (tx) =>
      tx.execute(sql`select * from create_verification(gen_random_uuid(), ${a.org}::uuid,
          ${a.agent}::uuid, ${a.keys[0]}::uuid, null::uuid, 'notion.create_page', 'notion',
          ${a.notion}::uuid, 'obj-1', now() - interval '1 minute', 'lite', 'sync', null::jsonb,
          ${`k-${randomUUID()}`}, ${H}, ${H}, '{}'::jsonb, null::integer)`),
    ).then(
      () => "stored",
      (e: unknown) => (e as { cause?: { code?: string } }).cause?.code,
    );
    expect(nullLimit).toBe("22023");
    expect(await used(a.org)).toBe(0);
    expect(await stored(a.org)).toEqual({ v: 0, e: 0, j: 0 });
    expect(await create(a.org, input(a, 1_000_000))).toBe("stored");
    expect(await used(a.org)).toBe(1);
  });

  it("20 parallel creates at limit 20 store 20 and count 20", async () => {
    const [a] = await w.pair();
    const out = await Promise.all(Array.from({ length: 20 }, () => create(a.org, input(a, 20))));
    expect(out.filter((x) => x === "stored")).toHaveLength(20);
    expect(await used(a.org)).toBe(20);
    expect(await stored(a.org)).toEqual({ v: 20, e: 20, j: 20 });
  });

  it("25 parallel creates at limit 20 store exactly 20 and refuse 5", async () => {
    const [a] = await w.pair();
    const out = await Promise.all(Array.from({ length: 25 }, () => create(a.org, input(a, 20))));
    expect(out.filter((x) => x === "stored")).toHaveLength(20);
    expect(out.filter((x) => x === "quota_exceeded")).toHaveLength(5);
    expect(await used(a.org)).toBe(20);
    expect(await stored(a.org)).toEqual({ v: 20, e: 20, j: 20 });
  });

  it("a raced replay of one key counts once", async () => {
    const [a] = await w.pair();
    const i = input(a, 5);
    const out = await Promise.all(
      Array.from({ length: 6 }, () => create(a.org, { ...i, id: uuidv7() })),
    );
    expect(out.filter((x) => x === "stored")).toHaveLength(1);
    expect(out.filter((x) => x === "replay")).toHaveLength(5);
    expect(await used(a.org)).toBe(1);
  });

  it("a replay raced at the limit: the winner commits, the replay is answered, another key is refused", async () => {
    const [a] = await w.pair();
    const k = input(a, 1);
    // tx1 creates key k and holds its uncommitted row and the org's usage row
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let created = () => {};
    const isCreated = new Promise<void>((r) => {
      created = r;
    });
    const first = withOrg(pgx.app, a.org, async (tx) => {
      const r = await createVerification(tx, k);
      created();
      await held;
      return r.replayed ? "replay" : "stored";
    });
    await isCreated;
    // tx2: the same key, waits on tx1's row; tx3: another key, waits on the usage row
    const second = create(a.org, { ...k, id: uuidv7() });
    const third = create(a.org, input(a, 1));
    for (let i = 0; ; i++) {
      const [q] = await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*) as n from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'
               and query like '%create_verification(%'`,
      );
      if (q?.n === "2") break;
      if (i > 200) throw new Error("the second and third creates never waited");
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    expect(await first).toBe("stored");
    expect(await second).toBe("replay");
    expect(await third).toBe("quota_exceeded");
    expect(await used(a.org)).toBe(1);
    expect(await stored(a.org)).toEqual({ v: 1, e: 1, j: 1 });
  });

  it("no session org: refused, nothing counted; a temporary org_daily_usage is not used", async () => {
    const [a] = await w.pair();
    const none = await pgx.app
      .transaction((tx) => createVerification(tx, input(a, 5)))
      .then(
        () => "stored",
        (e: unknown) => (e instanceof VerificationRefused ? e.refusal : e),
      );
    expect(none).toBe("not_found");
    // the runtime role shadows the table with a temporary one: the count still goes to public's
    await withOrg(pgx.app, a.org, async (tx) => {
      await tx.execute(
        sql`create temp table org_daily_usage (org_id uuid primary key, day date, verifications int)
              on commit drop`,
      );
      await createVerification(tx, input(a, 5));
      const [t] = await queryRows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from pg_temp.org_daily_usage`,
      );
      expect(t?.n).toBe(0);
    });
    expect(await used(a.org)).toBe(1);
  });

  it("the day is the UTC day of the database clock, whatever the session's time zone", async () => {
    const [a] = await w.pair();
    // UTC+14 and UTC−12: at any instant one of them is on another date than UTC
    for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12"]) {
      await withOrg(pgx.app, a.org, async (tx) => {
        await tx.execute(sql.raw(`set local time zone '${zone}'`));
        await createVerification(tx, input(a, 5));
        expect((await verificationsUsedToday(tx)).used).toBeGreaterThan(0);
      });
    }
    const rows = await queryRows<{ day: string; n: number; utc: string }>(
      pgx.admin,
      sql`select to_char(day, 'YYYY-MM-DD') as day, verifications as n,
                 to_char((clock_timestamp() at time zone 'UTC')::date, 'YYYY-MM-DD') as utc
            from org_daily_usage where org_id = ${a.org}::uuid`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.day).toBe(rows[0]?.utc);
    expect(rows[0]?.n).toBe(2);
  });
});

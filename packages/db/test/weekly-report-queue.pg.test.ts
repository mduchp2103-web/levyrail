// REAL POSTGRES: migration 0132 (ADR-027 §2.3, §2.4 items 2 to 4): the `weekly_report` kind of the
// chat queue. It is accepted on an email destination only, by the settings function and by the
// table. queue_weekly_report queues the latest closed week once per org, week and address, only
// inside its window (Monday 07:00 to Wednesday 07:00 UTC). Tenants A and B have the same
// destinations; what is queued for A is never B's.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { claimChatDeliveries, withOrg, writeNotificationSettings } from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const EVENTS4 = ["anomaly_alert", "kill_switch_on", "verification_mismatch", "weekly_report"];
/** Monday 14/12/2026 00:00 UTC; the week before it starts on Monday 7/12. */
const MON = "2026-12-14T00:00:00Z";
/** weekly_report_source('00000000-0000-4000-8000-000000000001', 2026-12-07). */
const PINNED_SOURCE = "11bdf816-e991-0b61-5ad3-e07c8c132aad";
const at = (offset: string) => sql`(${MON}::timestamptz + ${offset}::interval)`;

describePg("weekly_report in the chat queue (0132, real Postgres)", () => {
  let pgx: FreshPostgres;
  const org = {} as Record<K, string>;
  const user = {} as Record<K, string>;

  const destination = (k: K, channel: string, dest: string, events: string[], enabled = true) =>
    pgx.admin.execute(
      sql`insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
          values (${randomUUID()}::uuid, ${org[k]}::uuid, ${channel}, ${dest},
                  ${`{${events.join(",")}}`}::text[], ${enabled}, now())`,
    );
  const verified = (k: K, email: string) =>
    pgx.admin.execute(
      sql`insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at, used_at)
          values (${randomUUID()}::uuid, ${org[k]}::uuid, ${user[k]}::uuid, ${email},
                  encode(sha256(convert_to(${randomUUID()}, 'UTF8')), 'hex'),
                  now(), now() + interval '1 hour', now())`,
    );
  const queueAt = async (k: K, offset: string) =>
    Number(
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select queue_weekly_report_at(${org[k]}::uuid, ${at(offset)}) as n`,
        )
      )[0]?.n,
    );
  const queued = (k: K) =>
    queryRows<{
      destination: string;
      source_ok: boolean;
      due: string;
      expires: string;
      status: string;
      channel: string;
    }>(
      pgx.admin,
      sql`select destination, channel, status,
                 source_id = weekly_report_source(org_id, '2026-12-07') as source_ok,
                 to_char(next_attempt_at at time zone 'UTC', 'Dy HH24:MI') as due,
                 to_char(expires_at at time zone 'UTC', 'Dy DD HH24:MI') as expires
            from chat_deliveries where org_id = ${org[k]}::uuid and kind = 'weekly_report'
           order by destination`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(pgx.admin, k);
      user[k] = await createUser(pgx.admin, org[k]);
    }
  });
  beforeEach(async () => {
    await pgx.admin.execute(sql`delete from chat_deliveries`);
    await pgx.admin.execute(sql`delete from notification_destinations`);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the settings take weekly_report on an email destination, with the three other events", async () => {
    await verified("A", "ops@a.example");
    const out = await withOrg(pgx.app, org.A, (tx) =>
      writeNotificationSettings(tx, {
        userId: user.A,
        chatEnabled: false,
        chatCeiling: null,
        destinations: [
          {
            channel: "email",
            destination: "ops@a.example",
            events: [...EVENTS4].reverse() as never,
            enabled: true,
          },
        ],
      }),
    );
    expect(out).not.toBe("invalid_destination");
    expect(out === "invalid_destination" ? null : out.destinations.map((d) => d.events)).toEqual([
      EVENTS4,
    ]);
  });

  it("the settings refuse weekly_report on a telegram or slack destination, and five events", async () => {
    for (const [channel, events] of [
      ["telegram", ["weekly_report"]],
      ["slack", ["anomaly_alert", "weekly_report"]],
      ["email", [...EVENTS4, "anomaly_alert"]],
      ["email", ["weekly_digest"]],
    ] as const)
      await expectDbError(
        withOrg(pgx.app, org.A, (tx) =>
          writeNotificationSettings(tx, {
            userId: user.A,
            chatEnabled: false,
            chatCeiling: null,
            destinations: [
              { channel, destination: "x@a.example", events: events as never, enabled: true },
            ],
          }),
        ),
        channel === "email" ? /one to four different known events/ : /email destination only/,
      );
  });

  it("the table refuses weekly_report on a chat destination and takes it on an email one", async () => {
    await expectDbError(
      destination("A", "telegram", "12345", ["weekly_report"]),
      /notification_destinations_shape/,
    );
    await expectDbError(
      destination("A", "slack", "C123", ["anomaly_alert", "weekly_report"]),
      /notification_destinations_shape/,
    );
    await destination("A", "email", "ops@a.example", EVENTS4);
  });

  it("the window: Monday 00:00 to Wednesday 07:00 UTC gives the week before, due Monday 07:00", async () => {
    const rows = await queryRows<{
      o: string;
      week: string | null;
      due: string | null;
      exp: string | null;
    }>(
      pgx.admin,
      sql`select o, w.week::text as week,
                 to_char(w.due_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as due,
                 to_char(w.expires_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as exp
            from unnest(array['-1 second', '0', '6 hours 59 minutes', '1 day',
                              '2 days 6 hours 59 minutes 59 seconds', '2 days 7 hours',
                              '6 days 23 hours']) as o,
                 lateral weekly_report_window(${MON}::timestamptz + o::interval) w
           order by (${MON}::timestamptz + o::interval)`,
    );
    const inside = { week: "2026-12-07", due: "2026-12-14 07:00", exp: "2026-12-16 07:00" };
    const none = { week: null, due: null, exp: null };
    expect(rows).toEqual([
      // Sunday 23:59:59: the week of 30/11 is past its Wednesday.
      { o: "-1 second", ...none },
      { o: "0", ...inside },
      { o: "6 hours 59 minutes", ...inside },
      { o: "1 day", ...inside },
      { o: "2 days 6 hours 59 minutes 59 seconds", ...inside },
      { o: "2 days 7 hours", ...none },
      { o: "6 days 23 hours", ...none },
    ]);
  });

  it("queues one row per enabled email destination that lists it; again is nothing; B is B's", async () => {
    for (const k of ["A", "B"] as const) {
      const d = k.toLowerCase();
      await destination(k, "email", `ops@${d}.example`, ["weekly_report"]);
      await destination(k, "email", `cfo@${d}.example`, EVENTS4);
      await destination(k, "email", `off@${d}.example`, ["weekly_report"], false);
      await destination(k, "email", `alerts@${d}.example`, ["anomaly_alert"]);
      await destination(k, "telegram", `100${d === "a" ? 1 : 2}`, ["anomaly_alert"]);
    }
    expect(await queueAt("A", "1 hour")).toBe(2);
    expect(await queueAt("A", "1 day")).toBe(0);
    expect(await queueAt("A", "2 days 6 hours")).toBe(0);
    const a = await queued("A");
    expect(a).toEqual(
      ["cfo@a.example", "ops@a.example"].map((destination) => ({
        destination,
        channel: "email",
        status: "pending",
        source_ok: true,
        // Queued at 01:00, due from 07:00; expires on Wednesday 07:00.
        due: "Mon 07:00",
        expires: "Wed 16 07:00",
      })),
    );
    expect(await queued("B")).toEqual([]);
    expect(await queueAt("B", "1 day 2 hours")).toBe(2);
    expect((await queued("B")).map((r) => [r.destination, r.due])).toEqual([
      ["cfo@b.example", "Tue 02:00"],
      ["ops@b.example", "Tue 02:00"],
    ]);
    const sources = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(distinct source_id)::int as n from chat_deliveries where kind = 'weekly_report'`,
    );
    expect(sources).toEqual([{ n: 2 }]);
  });

  it("outside the window nothing is queued: no late week and no backlog", async () => {
    await destination("A", "email", "ops@a.example", ["weekly_report"]);
    for (const offset of ["-1 minute", "2 days 7 hours", "4 days", "6 days 23 hours 59 minutes"])
      expect(await queueAt("A", offset)).toBe(0);
    expect(await queued("A")).toEqual([]);
    // The next Monday queues only the week just closed (14/12), not the one it missed.
    expect(await queueAt("A", "7 days 8 hours")).toBe(1);
    const weeks = await queryRows<{ w: boolean }>(
      pgx.admin,
      sql`select source_id = weekly_report_source(org_id, '2026-12-14') as w from chat_deliveries`,
    );
    expect(weeks).toEqual([{ w: true }]);
  });

  it("an address added in the middle of the window still gets the closed week, once", async () => {
    await destination("A", "email", "ops@a.example", ["weekly_report"]);
    expect(await queueAt("A", "7 hours")).toBe(1);
    await destination("A", "email", "late@a.example", ["weekly_report"]);
    expect(await queueAt("A", "1 day 3 hours")).toBe(1);
    expect(await queueAt("A", "1 day 4 hours")).toBe(0);
    expect((await queued("A")).map((r) => r.destination)).toEqual([
      "late@a.example",
      "ops@a.example",
    ]);
    // The next Monday queues the next week for both addresses: a new source, a second e-mail each.
    expect(await queueAt("A", "7 days 8 hours")).toBe(2);
    const perAddress = await queryRows<{ destination: string; sources: number }>(
      pgx.admin,
      sql`select destination, count(distinct source_id)::int as sources from chat_deliveries
           where org_id = ${org.A}::uuid group by destination order by destination`,
    );
    expect(perAddress).toEqual([
      { destination: "late@a.example", sources: 2 },
      { destination: "ops@a.example", sources: 2 },
    ]);
  });

  it("weekly_report_orgs lists the orgs with an enabled email destination that lists it", async () => {
    await destination("A", "email", "ops@a.example", ["weekly_report"]);
    await destination("A", "email", "cfo@a.example", ["weekly_report"]);
    await destination("B", "email", "ops@b.example", ["weekly_report"], false);
    await destination("B", "email", "alerts@b.example", ["anomaly_alert"]);
    const rows = await queryRows<{ o: string }>(
      pgx.admin,
      sql`select o from weekly_report_orgs() o`,
    );
    expect(rows).toEqual([{ o: org.A }]);
  });

  it("the claim sends a due row while its destination lists the kind, else closes it", async () => {
    await destination("A", "email", "ops@a.example", ["weekly_report"]);
    await destination("B", "email", "ops@b.example", ["weekly_report"]);
    const row = (k: K, dest: string) =>
      pgx.admin.execute(
        sql`insert into chat_deliveries (id, org_id, kind, channel, destination, source_id, status,
                                         attempt, created_at, expires_at, next_attempt_at)
            values (${randomUUID()}::uuid, ${org[k]}::uuid, 'weekly_report', 'email', ${dest},
                    weekly_report_source(${org[k]}::uuid, '2026-12-07'), 'pending', 0, now(),
                    now() + interval '1 day', now())`,
      );
    await row("A", "ops@a.example");
    await row("B", "ops@b.example");
    await pgx.admin.execute(
      sql`update notification_destinations set events = '{anomaly_alert}' where org_id = ${org.B}::uuid`,
    );
    const claimed = await claimChatDeliveries(pgx.worker, 10);
    expect(claimed.map((c) => [c.orgId, c.kind, c.channel, c.destination])).toEqual([
      [org.A, "weekly_report", "email", "ops@a.example"],
    ]);
    const closed = await queryRows<{ status: string; failure_reason: string }>(
      pgx.admin,
      sql`select status, failure_reason from chat_deliveries where org_id = ${org.B}::uuid`,
    );
    expect(closed).toEqual([{ status: "failed", failure_reason: "destination_gone" }]);
  });

  it("only levyrail_worker runs the queueing; the internal clock variant is the owner's", async () => {
    const rows = await queryRows<{ f: string; r: string; run: boolean }>(
      pgx.admin,
      sql`select f, r, has_function_privilege(r, f, 'EXECUTE') as run
            from unnest(array['weekly_report_orgs()', 'queue_weekly_report(uuid)',
                              'queue_weekly_report_at(uuid,timestamptz)',
                              'weekly_report_window(timestamptz)',
                              'weekly_report_source(uuid,date)']) f,
                 unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth']) r
           order by f, r`,
    );
    const can = rows.filter((x) => x.run).map((x) => `${x.f} ${x.r}`);
    expect(can).toEqual([
      "queue_weekly_report(uuid) levyrail_worker",
      "weekly_report_orgs() levyrail_worker",
    ]);
    await expectDbError(
      withOrg(pgx.app, org.A, (tx) => tx.execute(sql`select queue_weekly_report(${org.A}::uuid)`)),
      /permission denied/,
    );
    // The worker's call uses the database clock: inside or outside the window, it never throws.
    await destination("A", "email", "ops@a.example", ["weekly_report"]);
    const n = await queryRows<{ n: number }>(
      pgx.worker,
      sql`select queue_weekly_report(${org.A}::uuid) as n`,
    );
    expect([0, 1]).toContain(Number(n[0]?.n));
  });

  it("the window and the source do not depend on the session's TimeZone or DateStyle", async () => {
    const c = await pgx.adminPool.connect();
    const read = async () =>
      (
        await c.query<{ week: string; due: string; src: string }>(
          `select to_char(w.week, 'YYYY-MM-DD') as week, to_char(w.due_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as due,
                  weekly_report_source('00000000-0000-4000-8000-000000000001', date '2026-12-07')::text as src
             from weekly_report_window(timestamptz '2026-10-26 08:00:00+00') w`,
        )
      ).rows[0];
    try {
      await c.query("begin");
      await c.query("set local timezone = 'UTC'");
      await c.query("set local datestyle = 'ISO, MDY'");
      const utc = await read();
      // The day after the end of summer time in Europe: a day of 25 hours there.
      expect(utc?.week).toBe("2026-10-19");
      expect(utc?.due).toBe("2026-10-26 07:00");
      await c.query("set local timezone = 'Europe/Warsaw'");
      await c.query("set local datestyle = 'German'");
      const local = await read();
      await c.query("set local timezone = 'UTC'");
      expect(local).toEqual(utc);
      // The derivation is pinned: a change between deploys would queue a week twice.
      expect(utc?.src).toBe(PINNED_SOURCE);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("two runs at once queue each row once", async () => {
    await destination("A", "email", "ops@a.example", ["weekly_report"]);
    await destination("A", "email", "cfo@a.example", ["weekly_report"]);
    const c1 = await pgx.adminPool.connect();
    const c2 = await pgx.adminPool.connect();
    try {
      await c1.query("begin");
      await c2.query("begin");
      const n1 =
        (
          await c1.query<{ n: number }>(
            `select queue_weekly_report_at($1, timestamptz '${MON}' + interval '8 hours') as n`,
            [org.A],
          )
        ).rows[0]?.n ?? -1;
      // The second waits on the first's rows of the unique key, then inserts nothing.
      const q2 = c2.query<{ n: number }>(
        `select queue_weekly_report_at($1, timestamptz '${MON}' + interval '9 hours') as n`,
        [org.A],
      );
      await c1.query("commit");
      const n2 = (await q2).rows[0]?.n ?? -1;
      await c2.query("commit");
      expect([n1, n2]).toEqual([2, 0]);
    } finally {
      await c1.query("rollback").catch(() => undefined);
      await c2.query("rollback").catch(() => undefined);
      c1.release();
      c2.release();
    }
    expect((await queued("A")).length).toBe(2);
  });

  it("a locked org gets no row; no org is refused", async () => {
    const locked = await createOrg(pgx.admin, "locked");
    await pgx.admin.execute(
      sql`insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
          values (${randomUUID()}::uuid, ${locked}::uuid, 'email', 'ops@locked.example', '{weekly_report}', true, now())`,
    );
    await pgx.admin.execute(sql`select lock_account(${locked}::uuid, 'operator one', 'test lock')`);
    const n = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select queue_weekly_report_at(${locked}::uuid, ${at("8 hours")}) as n`,
    );
    expect(n).toEqual([{ n: 0 }]);
    await expectDbError(
      pgx.admin.execute(sql`select queue_weekly_report_at(null, ${at("8 hours")})`),
      /queue_weekly_report: an org and a time/,
    );
  });
});

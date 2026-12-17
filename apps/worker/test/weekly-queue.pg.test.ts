// REAL POSTGRES: the worker queues the weekly report (ADR-027 §2.3, AC-W1, AC-D1, AC-D6) as the
// runtime role, for the orgs that listen and only for them. Two orgs, each with an e-mail address.
// The week is the database's: outside Monday 07:00 to Wednesday 07:00 UTC nothing is queued, which
// is also the answer of the pass when it runs now (the clock is not replaced), so the queueing at
// a given time is exercised through the pass of the day: the assertion is the shape, not the count.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { queueWeeklyReports } from "../src/index.js";

describePg("queueing the weekly report as the worker (real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const name of ["A", "B", "C"]) orgs.push(await createOrg(pgx.admin, name));
    // A and B listen on one address each; C has an address that does not list the weekly report.
    const insert = (org: string, address: string, events: string[], enabled: boolean) =>
      pgx.admin.execute(
        sql`insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
             values (gen_random_uuid(), ${org}::uuid, 'email', ${address},
                     ${sql.raw(`array[${events.map((e) => `'${e}'`).join(",")}]::text[]`)}, ${enabled}, now())`,
      );
    await insert(orgs[0] ?? "", "a@a.example", ["weekly_report"], true);
    await insert(orgs[1] ?? "", "b@b.example", ["weekly_report", "anomaly_alert"], true);
    await insert(orgs[2] ?? "", "c@c.example", ["anomaly_alert"], true);
    await insert(orgs[2] ?? "", "c2@c.example", ["weekly_report"], false);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("lists only the orgs with an enabled e-mail destination that has the event, and counts per org", async () => {
    const r = await queueWeeklyReports(pgx.worker);
    expect(r.orgs).toBe(2);
    expect(r.failedOrgs).toBe(0);
    // Either the window is open (one row per org) or it is not (nothing): never another count.
    expect([0, 2]).toContain(r.queued);
    const rows = await queryRows<{ org_id: string; destination: string; kind: string }>(
      pgx.admin,
      sql`select org_id, destination, kind from chat_deliveries where kind = 'weekly_report' order by destination`,
    );
    expect(rows.length).toBe(r.queued);
    for (const row of rows) expect([orgs[0], orgs[1]]).toContain(row.org_id);
    // A second pass queues nothing new (the queue's unique key).
    const again = await queueWeeklyReports(pgx.worker);
    expect(again.queued).toBe(0);
    expect(
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from chat_deliveries where kind = 'weekly_report'`,
        )
      )[0]?.n,
    ).toBe(r.queued);
  });

  it("inside the window the rows are exactly one per listening org, none for the others, and a second call adds none", async () => {
    // The pass above runs at the database's clock, which is outside the window on most days, so
    // the shape of the rows is driven at a fixed Tuesday through the owner-only variant.
    await pgx.admin.execute(sql`delete from chat_deliveries where kind = 'weekly_report'`);
    const at = "2026-12-15T10:00:00Z";
    const queue = async (org: string | undefined) =>
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select queue_weekly_report_at(${org}::uuid, ${at}::timestamptz) as n`,
        )
      )[0]?.n;
    expect(await queue(orgs[0])).toBe(1);
    expect(await queue(orgs[1])).toBe(1);
    // C has an address that does not list the report and one that is switched off: nothing.
    expect(await queue(orgs[2])).toBe(0);
    expect(await queue(orgs[0])).toBe(0);
    const rows = await queryRows<{ org_id: string; destination: string }>(
      pgx.admin,
      sql`select org_id, destination from chat_deliveries where kind = 'weekly_report' order by destination`,
    );
    expect(rows).toEqual([
      { org_id: orgs[0], destination: "a@a.example" },
      { org_id: orgs[1], destination: "b@b.example" },
    ]);
  });

  it("the web's role cannot queue or list (only the worker runs the two functions)", async () => {
    const err: unknown = await queueWeeklyReports(pgx.app).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    // drizzle wraps every failure as "Failed query": the permission is in the cause.
    expect(String((err as Error).cause)).toMatch(/permission denied for function/);
  });
});

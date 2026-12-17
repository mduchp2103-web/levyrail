import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";

/** What one queueing pass did, as counts only: never an address, an org id or a name. */
export interface WeeklyQueueReport {
  /** Orgs that have an enabled e-mail destination listening for the weekly report. */
  orgs: number;
  /** Rows newly queued (0 outside the window of the latest closed week, and for a week already queued). */
  queued: number;
  /** Orgs whose own call failed: they are tried again by the next pass. */
  failedOrgs: number;
}

/**
 * Queues the latest closed week for every org that listens (ADR-027 §2.3). The orgs come from
 * `weekly_report_orgs()` (ids only); each is queued by its own call, so one org's failure delays no
 * other and a call is its own transaction (rule 3). Every call is idempotent: the queue's unique key
 * allows one row per org, week and address, so two workers or two passes insert nothing new, and
 * outside the window (Monday 07:00 to Wednesday 07:00 UTC) the function queues nothing, so a week
 * is never queued late and downtime leaves no backlog. The week is read from the database's clock.
 */
export async function queueWeeklyReports(db: Db): Promise<WeeklyQueueReport> {
  const listed: unknown = await db.execute(sql`select weekly_report_orgs() as org`);
  const orgs = (listed as { rows: { org: string }[] }).rows.map((r) => r.org);
  const out: WeeklyQueueReport = { orgs: orgs.length, queued: 0, failedOrgs: 0 };
  for (const org of orgs) {
    try {
      const r: unknown = await db.execute(sql`select queue_weekly_report(${org}::uuid) as n`);
      out.queued += (r as { rows: { n: number }[] }).rows[0]?.n ?? 0;
    } catch {
      out.failedOrgs++;
    }
  }
  return out;
}

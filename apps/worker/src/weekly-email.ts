import {
  type Db,
  contentErasedAt,
  organizations,
  readReportWindow,
  withOrgSnapshot,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { type WeeklyReportEmail, buildWeeklyReportEmail } from "@levyrail/notify";
import { eq } from "drizzle-orm";

// The text of one weekly report e-mail (ADR-027 §2.3, AC-W3 to W9): built when the row is claimed,
// from a fresh read of the week as the org itself, so a cost that was settled since shows as
// settled. The week is the latest week closed at the moment of the claim (a row lives from Monday
// 07:00 to Wednesday 07:00 UTC only), so no value of the row decides it.

const DAY = 86_400_000;

/** The Monday 00:00 UTC that starts the week before the one `now` is in, and the Monday after it. */
export function closedWeek(now: Date): { from: Date; to: Date; start: string } {
  const t = now.getTime();
  const sinceMonday = ((new Date(t).getUTCDay() + 6) % 7) * 24 * 3_600_000 + (t % DAY);
  const to = new Date(t - sinceMonday);
  const from = new Date(to.getTime() - 7 * DAY);
  return { from, to, start: from.toISOString().slice(0, 10) };
}

/**
 * The subject and text of the week's e-mail for one org, or `null` when it must not be sent (the
 * org is gone, or its content was erased: an erased org gets nothing). The amounts stay integer
 * strings of micro-units (rule 1); an unknown cost stays a count of pending actions (rule 7). One
 * snapshot holds the erasure check, the name and the week's figures. The week is the one closed at
 * the moment of the claim by the database's clock (the queue's own), unless a test gives `now`.
 */
export async function buildWeeklyMail(
  db: Db,
  orgId: string,
  dashboardOrigin: string,
  now?: () => Date,
): Promise<WeeklyReportEmail | null> {
  return withOrgSnapshot(db, orgId, async (tx) => {
    if ((await contentErasedAt(tx, orgId)) !== null) return null;
    const [o] = await tx
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    if (o === undefined) return null;
    let at = now?.();
    if (at === undefined) {
      const r: unknown = await tx.execute(sql`select clock_timestamp() as t`);
      const t = (r as { rows: { t: string | Date }[] }).rows[0]?.t;
      at = new Date(t ?? Number.NaN);
    }
    if (Number.isNaN(at.getTime())) throw new Error("the database gave no time");
    const week = closedWeek(at);
    const w = await readReportWindow(tx, { from: week.from, to: week.to, limit: 1 });
    return buildWeeklyReportEmail({
      orgName: o.name,
      weekStart: week.start,
      totals: w.totals,
      cost: w.cost.map((c) => ({
        currency: c.currency,
        meteredMicros: c.meteredMicros.toString(),
        selfReportedMicros: c.selfReportedMicros.toString(),
        reconciledMicros: c.reconciledMicros.toString(),
        pendingActions: c.pendingActions,
      })),
      x402Payments: w.x402Payments.reduce((n, p) => n + p.payments, 0),
      dashboardOrigin,
    });
  });
}

import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/** What `recordReportExport` was given; the org is the session's (`withOrg`), never an argument. */
export interface ReportExportRecordInput {
  /** A person's user of exactly the session's org, with the role `admin` or `owner`. */
  readonly userId: string;
  /** `YYYY-MM`, the month of the file. */
  readonly month: string;
  /** The number of rows in the file: 0 to 50 000. */
  readonly rows: number;
}

/**
 * Records one audit export (ADR-027 §2.7, AC-X4). Run it alone in its own `withOrg(orgId)`
 * transaction and await that: the first byte of the file is sent only after the transaction has
 * committed. It throws, with nothing written, when the user is not an admin or owner of the
 * session's org (`insufficient_privilege`) or the month is out of shape (`check_violation`), and
 * a `RangeError` before any query when `rows` is not an integer from 0 to 50 000. The route checks
 * all of them first, so any of them is a `500`.
 */
export async function recordReportExport(
  tx: Db,
  input: ReportExportRecordInput,
): Promise<{ readonly id: string; readonly createdAt: Date }> {
  if (!Number.isInteger(input.rows) || input.rows < 0 || input.rows > 50_000)
    throw new RangeError("rows must be an integer from 0 to 50000");
  const result: unknown = await tx.execute(
    sql`select id, created_at from record_report_export(${input.userId}::uuid, ${input.month}, ${input.rows}::integer)`,
  );
  const rows = Array.isArray(result) ? result : (result as { rows: unknown[] }).rows;
  const row = rows[0] as { id: string; created_at: Date | string } | undefined;
  if (row === undefined) throw new Error("record_report_export returned no row");
  return { id: row.id, createdAt: new Date(row.created_at) };
}

// The audit export on PostgreSQL (ADR-027 §2.6, §2.7; docs/api-spec-v1.md §4.12b). The rows come
// from `readReportWindow` in one `withOrgSnapshot` of the session's org (a read-only repeatable-read
// transaction, so `rowCount` and `rows` agree); the record comes from `recordReportExport` alone in
// its own `withOrg` transaction, awaited before the route sends a byte (hard rules 2, 3 and 5). The
// org is the session's in both: the database reads it from the transaction setting, and this store
// accepts it only from the route, which has it from the session.
import {
  type Db,
  readReportWindow,
  recordReportExport,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import type { ExportStore } from "./routes/report-export.js";

export function dbReportExportStore(db: Db): ExportStore {
  return {
    read: (orgId, window, limit) =>
      withOrgSnapshot(db, orgId, async (tx) => {
        const w = await readReportWindow(tx, { from: window.from, to: window.to, limit });
        return { rowCount: w.rowCount, rows: w.rows, more: w.more };
      }),
    record: async ({ orgId, userId, month, rows }) => {
      await withOrg(db, orgId, (tx) => recordReportExport(tx, { userId, month, rows }));
    },
  };
}

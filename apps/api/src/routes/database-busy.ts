// A wait the database ended, or a transaction it could not order: a lock timeout (`55P03`), a
// statement timeout (`57014`), a serialisation failure (`40001`) or a deadlock (`40P01`). The
// transaction that raised it rolled back. Each caller does all its writes in that one transaction,
// so nothing was written and the answer is the retryable `503 service_unavailable` with
// `Retry-After`, as the confirmation routes answer (audit A14-2). Used by the two publication routes,
// whose database functions take the row `FOR UPDATE` (0097, 0185).
import { sqlState } from "../sql-state.js";

const BUSY = new Set(["55P03", "57014", "40001", "40P01"]);

export function databaseBusy(e: unknown): boolean {
  const code = sqlState(e);
  return code !== undefined && BUSY.has(code);
}

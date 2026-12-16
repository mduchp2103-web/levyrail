import { sql } from "drizzle-orm";
import type { Db } from "./db.js";

/** What `reserve_plan` stores (ADR-022 §4). The route has validated it against the contract. */
export interface PlanReservationInput {
  readonly email: string;
  readonly plan: string;
  readonly clients: number;
  readonly consent: boolean;
  readonly consentTextVersion: string;
}

/**
 * Records a reservation through `reserve_plan` (migration 0120, ADR-022 §4), the table's only
 * writer. It returns nothing on purpose: a new and a known (email, plan) look the same, and the
 * route answers `202` either way. A refused input throws the database's error (`code` `22023`, a
 * fixed message that never echoes the address; the driver's wrapper, which lists the parameters,
 * is dropped); any error must fail the request, never count as accepted.
 * - `email` is `normalizeEmail(raw)` of the contract (trimmed, NFC, lower case): the database
 *   refuses any other form (`22023`) rather than storing a second spelling of one address.
 * - Call it on the app pool after the human check and the limits; the auth pool cannot. Both a
 *   new and a known (email, plan) write a row and commit with a WAL flush, so the call's own
 *   timing does not tell them apart; keep it so (no read-only fast path in front of it).
 */
export async function reservePlan(db: Db, r: PlanReservationInput): Promise<void> {
  try {
    await db.execute(
      sql`select reserve_plan(${r.email}, ${r.plan}, ${r.clients}::integer, ${r.consent}, ${r.consentTextVersion})`,
    );
  } catch (err) {
    // The driver's wrapper repeats the query's parameters, the address among them, in its
    // message; a caller that logs the error must never log the address (ADR-022 §4). Rethrow the
    // database's own error (fixed message, SQLSTATE in `code`) or a fixed one.
    const hasCode = (e: unknown): e is Error =>
      e instanceof Error && typeof (e as { code?: unknown }).code === "string";
    // The driver's own error, unwrapped: no parameters on it.
    if (hasCode(err) && !("params" in err)) throw err;
    const cause: unknown = err instanceof Error ? err.cause : undefined;
    if (hasCode(cause)) throw cause;
    // The inner error, never the wrapper: the wrapper carries the parameters, the address among them.
    // eslint-disable-next-line preserve-caught-error -- attaching `err` would leak the address
    throw new Error("reserve_plan failed", { cause });
  }
}

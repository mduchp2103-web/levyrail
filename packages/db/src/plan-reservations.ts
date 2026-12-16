import { sql } from "drizzle-orm";
import type { Db } from "./db.js";

/**
 * A refusal or failure of `reserve_plan`, without the address: `message` is fixed, `code` the
 * SQLSTATE (`22023` for an input `reserve_plan` refused; anything else is a failure).
 */
export class ReservePlanError extends Error {
  override readonly name = "ReservePlanError";
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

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
 * route answers `202` either way. It throws only a `ReservePlanError` (fixed message, `code`):
 * `22023` is a refused input (a `400`); anything else must fail the request, never count as
 * accepted. No error it throws carries the address.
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
    // Only reserve_plan's own refusals pass through: SQLSTATE 22023 with a fixed message. Every
    // other error becomes a fixed one that keeps only its SQLSTATE, because the driver's wrapper
    // lists the query's parameters and a check violation's `detail` names the failing row, the
    // address among them (ADR-022 §4; C4 S1 on #1447).
    const pgError = [err, err instanceof Error ? err.cause : undefined].find(
      (e): e is Error & { code: string } =>
        e instanceof Error && typeof (e as { code?: unknown }).code === "string",
    );
    if (pgError?.code === "22023" && pgError.message.startsWith("reserve_plan: ")) {
      throw new ReservePlanError(pgError.message, pgError.code);
    }
    throw new ReservePlanError("reserve_plan failed", pgError?.code);
  }
}

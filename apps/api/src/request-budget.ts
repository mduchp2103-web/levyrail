// The first half of a request's time budget, for the database steps that must not run on after the
// answer (ADR-005 §19 and §21). The budget middleware of `app.ts` answers `503` when the whole budget
// is gone and cannot stop the handler.
import { type Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import type { Context } from "hono";

/** `performance.now()` at the start of the request (the budget middleware sets it), else now. */
export function requestStartedAt(c: Context): number {
  const v: unknown = (c as unknown as { get(key: string): unknown }).get("requestStartedAt");
  return typeof v === "number" ? v : performance.now();
}

/** When half of the budget (`timeoutMs` of the app, default 10 000) is gone, on `performance.now()`. */
export const halfBudgetDeadline = (started: number, timeoutMs: number | undefined): number =>
  started + Math.floor((timeoutMs ?? 10_000) / 2);

/** Half of the budget was gone before the step began: nothing was written. */
export class NoTimeLeft extends Error {}

/**
 * First in the transaction of the step: refuses (`NoTimeLeft`) once `deadline` has passed, also when
 * the wait for a connection used the time, and limits each later statement of this transaction to what
 * was left. A step of one statement so begins in the first half and ends before the budget does; the
 * database rolls back one that is longer (`57014`).
 */
export async function limitToDeadline(tx: Db, deadline: number): Promise<void> {
  const left = () => Math.floor(deadline - performance.now());
  const time = left();
  if (time < 1) throw new NoTimeLeft();
  await tx.execute(sql`select set_config('statement_timeout', ${String(time)}, true)`);
  if (left() < 1) throw new NoTimeLeft();
}

import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";

/** What one pass did, as a count only: never an org id, a switch id or an endpoint. */
export interface KillSwitchEventsReport {
  /** Calls that found a change to work on (each wrote the events of at most `BATCH_ORGS` orgs). */
  readonly calls: number;
}

/** Orgs per call: the most `store_kill_switch_events` accepts (ADR-028 §2.2, amended 18/12). */
export const KILL_SWITCH_EVENTS_BATCH_ORGS = 100;

/**
 * Calls per pass. A pass is the worker's, not the switch's: a change that reaches more orgs than
 * this waits for the next poll, so one huge change never holds the process for long.
 */
export const KILL_SWITCH_EVENTS_MAX_CALLS = 50;

/**
 * Writes the `kill_switch.changed` events of the changes that are not complete (ADR-028 §2.2,
 * amended 18/12). Each call to `store_kill_switch_events` is its own transaction: it writes the
 * events of one batch of orgs and moves that change's cursor, or it does nothing at all. The pass
 * stops on the first `false` (nothing claimable now), once the loop is told to stop (no call is made after the signal; a call in flight is one transaction and ends whole or not at all) and after `KILL_SWITCH_EVENTS_MAX_CALLS`
 * calls; an error is not caught here, so the loop says it once, by class, and the next poll goes
 * on from the stored cursor. The pass takes no kill switch lock: the setters never wait for it
 * and it never delays a stop of dispatch (AC-E5).
 */
export async function storeKillSwitchEvents(
  db: Db,
  stopped: () => boolean = () => false,
): Promise<KillSwitchEventsReport> {
  let calls = 0;
  while (calls < KILL_SWITCH_EVENTS_MAX_CALLS && !stopped()) {
    const res: unknown = await db.execute(
      sql`select store_kill_switch_events(${KILL_SWITCH_EVENTS_BATCH_ORGS}::integer) as worked`,
    );
    if ((res as { rows: { worked: boolean }[] }).rows[0]?.worked !== true) break;
    calls++;
  }
  return { calls };
}

// REAL POSTGRES: the checks of one run stay within the 32 that the mismatch webhook body may name
// (`WebhookVerificationMismatch.failed_checks`, `.max(32)`; C4 on #1737). A run's failed checks
// are checks of the action: the managed set, or the delegated action's planned checks, which the
// database bounds. If either bound grows past 32, raise the contract's first.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { VERIFICATION_CHECKS } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const BODY_MAX = 32;

describePg("a run names at most 32 checks (real Postgres)", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the managed checks and the planned-checks bound are within the body's 32", async () => {
    expect(VERIFICATION_CHECKS.length).toBeLessThanOrEqual(BODY_MAX);
    const [c] = await queryRows<{ def: string }>(
      pgx.admin,
      sql`select pg_get_constraintdef(oid) as def from pg_constraint
           where conrelid = 'public.actions'::regclass and conname = 'actions_planned_checks_valid'`,
    );
    const bound = /cardinality\(planned_checks\) <= (\d+)/.exec(c?.def ?? "");
    expect(bound).not.toBeNull();
    expect(Number(bound?.[1])).toBeLessThanOrEqual(BODY_MAX);
  });
});

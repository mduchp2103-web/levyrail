// REAL POSTGRES (as the worker's own role), F8-1 and F8-2 (ADR-027 A2 §7.2 item 5): the weekly e-mail as the worker builds it
// says when Levyrail's own read did not match and counts the approvals that did not hold, from the
// database function's own totals (not a stand-in). Two orgs: each mail holds its own org's figures.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { buildWeeklyMail } from "../src/index.js";

// Actions are made now; the closed week is the one before the week of `now`, so the clock is a week on.
const A_WEEK_ON = () => new Date(Date.now() + 7 * 86_400_000);
const ORIGIN = "https://app.example.test";

describePg("the weekly e-mail: approval and verification states (real Postgres)", () => {
  let pgx: FreshPostgres;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const owner = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  const made = async (
    t: DelegatedTenant,
    c: { auth: string; verification?: "VERIFIED" | "FAILED" },
  ) => {
    const succeeded = c.verification !== undefined;
    const s = await startDelegated(pgx.app, t, t.keys[0], {
      token: succeeded,
      plan: ["http_check"],
    });
    if (succeeded) await reportDelegated(pgx.app, s, "succeeded");
    await owner(sql`update actions set authorization_status = ${c.auth},
                      verification_status = ${c.verification ?? "NOT_CHECKED"}
                    where id = ${s.action}::uuid`);
  };

  it("each org's mail says its own failed reads and approvals that did not hold, and no other's", async () => {
    const a = await delegatedTenant(pgx, "WeA", 1_000_000n);
    const b = await delegatedTenant(pgx, "WeB", 1_000_000n);
    for (const c of [
      { auth: "AUTHORIZED", verification: "FAILED" as const },
      { auth: "AUTHORIZED", verification: "FAILED" as const },
      { auth: "AUTHORIZED", verification: "VERIFIED" as const },
      { auth: "INVALIDATED" },
      { auth: "EXPIRED" },
    ])
      await made(a, c);
    // Org B has only a matched read: none of the new lines.
    await made(b, { auth: "AUTHORIZED", verification: "VERIFIED" });

    const mailA = await buildWeeklyMail(pgx.worker, a.org, ORIGIN, A_WEEK_ON);
    const mailB = await buildWeeklyMail(pgx.worker, b.org, ORIGIN, A_WEEK_ON);
    const la = (mailA?.text ?? "").split("\n");
    const at = la.findIndex((x) => x.startsWith("  Ended SUCCEEDED: 3"));
    expect(at).toBeGreaterThan(-1);
    // F8-1: a part of the successes, on the line right under them.
    expect(la[at + 1]).toBe("    Of these, Levyrail's check did not find what was declared: 2");
    // F8-2: counted apart, and not in "Approved by a person".
    expect(la).toContain("  Approved by a person: 3");
    expect(la).toContain("  Did not run, because it changed: 1");
    expect(la).toContain("  Did not run in time: 1");
    const text = mailB?.text ?? "";
    expect(text).toContain("Ended SUCCEEDED: 1");
    expect(text).not.toMatch(
      /did not find what was declared|Did not run, because it changed|Did not run in time/,
    );
  });
});

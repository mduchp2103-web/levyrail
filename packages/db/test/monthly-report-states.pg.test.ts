// REAL POSTGRES, F8-1 and F8-2 (ADR-027 A2): the report says when Levyrail's own check did not
// match, and when an approval lost its validity, and counts both apart. Two tenants (A, B), each
// with its own site, agent, user and keys; each report holds its own org's rows only.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, readMonthlyReport, readReportWindow, withOrgSnapshot } from "../src/index.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

type Approval = "approved" | "refused" | "waiting" | "invalidated" | "expired" | null;
interface Case {
  readonly name: string;
  readonly policy: "ALLOW" | "DENY" | "REQUIRE_APPROVAL";
  /** A person decided it (the fixture's approval row is kept); `reject` turns it into a refusal. */
  readonly decided: boolean;
  readonly decision?: "reject";
  /** The authorization's end state, or AUTHORIZED with `verification` for a succeeded action. */
  readonly auth:
    "PENDING" | "AUTHORIZED" | "DENIED" | "REJECTED" | "INVALIDATED" | "EXPIRED" | "CANCELLED";
  readonly verification?: "VERIFIED" | "FAILED" | "NOT_CHECKED";
  readonly approval: Approval;
}

const CASES: readonly Case[] = [
  // F8-2: a person approved, then the authorization ended: the end state is read first.
  { name: "approved, then invalidated", policy: "REQUIRE_APPROVAL", decided: true, auth: "INVALIDATED", approval: "invalidated" },
  { name: "approved, then expired", policy: "REQUIRE_APPROVAL", decided: true, auth: "EXPIRED", approval: "expired" },
  { name: "waiting, then expired", policy: "REQUIRE_APPROVAL", decided: false, auth: "EXPIRED", approval: "expired" },
  // No person was needed, or none decided before a withdrawal: null.
  { name: "allowed, then invalidated", policy: "ALLOW", decided: false, auth: "INVALIDATED", approval: null },
  { name: "allowed, then expired", policy: "ALLOW", decided: false, auth: "EXPIRED", approval: null },
  { name: "waiting, then withdrawn", policy: "REQUIRE_APPROVAL", decided: false, auth: "CANCELLED", approval: null },
  // Approved, then withdrawn: it stays approved.
  { name: "approved, then withdrawn", policy: "REQUIRE_APPROVAL", decided: true, auth: "CANCELLED", approval: "approved" },
  // The states that do not change: refused, waiting, denied by the policy, allowed but decided.
  { name: "refused", policy: "REQUIRE_APPROVAL", decided: true, decision: "reject", auth: "REJECTED", approval: "refused" },
  // Not reached by the transitions today (REJECTED ends it); counted once if it ever is.
  { name: "refused, then invalidated", policy: "REQUIRE_APPROVAL", decided: true, decision: "reject", auth: "INVALIDATED", approval: "invalidated" },
  { name: "waiting", policy: "REQUIRE_APPROVAL", decided: false, auth: "PENDING", approval: "waiting" },
  { name: "denied by the policy", policy: "DENY", decided: false, auth: "DENIED", approval: null },
  { name: "allowed, a person approved, then invalidated", policy: "ALLOW", decided: true, auth: "INVALIDATED", approval: "invalidated" },
  // F8-1: three successes, told apart by Levyrail's own check.
  { name: "succeeded, own read failed", policy: "REQUIRE_APPROVAL", decided: true, auth: "AUTHORIZED", verification: "FAILED", approval: "approved" },
  { name: "succeeded, own read passed", policy: "REQUIRE_APPROVAL", decided: true, auth: "AUTHORIZED", verification: "VERIFIED", approval: "approved" },
  { name: "succeeded, not checked", policy: "REQUIRE_APPROVAL", decided: true, auth: "AUTHORIZED", verification: "NOT_CHECKED", approval: "approved" },
]; // prettier-ignore

describePg("F8-1 and F8-2: the report's verification and approval states (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The owner sets a later state as the product would leave it (triggers off), not as a route. */
  const owner = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });

  const made = async (t: DelegatedTenant, c: Case) => {
    const succeeded = c.verification !== undefined;
    const s = await startDelegated(app, t, t.keys[0], {
      token: succeeded,
      plan: ["http_check"],
    });
    if (succeeded) await reportDelegated(app, s, "succeeded");
    // An ALLOW names the policy version that decided it (0031); REQUIRE_APPROVAL may name none.
    await owner(sql`update actions set policy_decision = ${c.policy},
                      policy_version = ${c.policy === "REQUIRE_APPROVAL" ? null : 1},
                      authorization_status = ${c.auth},
                      verification_status = ${c.verification ?? "NOT_CHECKED"}
                    where id = ${s.action}::uuid`);
    if (!c.decided) await owner(sql`delete from approvals where action_id = ${s.action}::uuid`);
    if (c.decision === "reject")
      await owner(
        sql`update approvals set decision = 'reject' where action_id = ${s.action}::uuid`,
      );
    return s.action;
  };

  const report = (t: DelegatedTenant) => {
    const now = Date.now();
    return withOrgSnapshot(app, t.org, (tx) =>
      readReportWindow(tx, {
        from: new Date(now - 86_400_000),
        to: new Date(now + 86_400_000),
        limit: 100,
      }),
    );
  };

  it("each row's approval and verification, and the totals, in each tenant", async () => {
    const a = await delegatedTenant(pgx, "RsA", 1_000_000n);
    const b = await delegatedTenant(pgx, "RsB", 1_000_000n);
    const ids = new Map<DelegatedTenant, Map<string, Case>>();
    for (const t of [a, b]) {
      const m = new Map<string, Case>();
      for (const c of CASES) m.set(await made(t, c), c);
      ids.set(t, m);
      // A sandbox row is in no report (ADR-014), whatever its states.
      const sandboxed = await made(t, CASES[0] as Case);
      await owner(sql`update actions set sandbox = true where id = ${sandboxed}::uuid`);
    }
    for (const t of [a, b]) {
      const mine = ids.get(t) ?? new Map<string, Case>();
      const w = await report(t);
      expect(w.rows.map((r) => r.actionId).sort()).toEqual([...mine.keys()].sort());
      for (const r of w.rows) {
        const c = mine.get(r.actionId);
        expect({ name: c?.name, approval: r.approval, verification: r.verification }).toEqual({
          name: c?.name,
          approval: c?.approval,
          verification: c?.verification ?? "NOT_CHECKED",
        });
      }
      // Each total is the count of its rows, so the two cannot drift apart.
      const rows = (f: (r: (typeof w.rows)[number]) => boolean) => w.rows.filter(f).length;
      expect(w.totals).toMatchObject({
        proposed: CASES.length,
        // Only the approvals still valid at the end.
        approvedByPerson: rows((r) => r.approval === "approved"),
        refusedByPerson: rows((r) => r.approval === "refused"),
        refusedByPolicy: rows((r) => r.policyDecision === "DENY"),
        invalidated: rows((r) => r.approval === "invalidated"),
        expired: rows((r) => r.approval === "expired"),
        succeeded: rows((r) => r.outcome === "SUCCEEDED"),
        // A part of `succeeded`, not next to it.
        verificationFailed: rows((r) => r.outcome === "SUCCEEDED" && r.verification === "FAILED"),
      });
      expect(w.totals).toMatchObject({
        approvedByPerson: 4,
        refusedByPerson: 1,
        refusedByPolicy: 1,
        invalidated: 3,
        expired: 2,
        succeeded: 3,
        verificationFailed: 1,
      });
    }
  });

  it("F8-5: a month of the years 0001 to 0099 is that month, not one of the 1900s", async () => {
    for (const name of ["RyA", "RyB"]) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      const s = await startDelegated(app, t, t.keys[0], { token: false });
      await owner(
        sql`update actions set created_at = '0050-01-15T00:00:00Z' where id = ${s.action}::uuid`,
      );
      const month = (m: string) =>
        withOrgSnapshot(app, t.org, (tx) => readMonthlyReport(tx, { month: m, limit: 10 }));
      expect((await month("0050-01")).rows.map((r) => r.actionId)).toEqual([s.action]);
      expect((await month("1950-01")).rows).toEqual([]);
      expect((await month("0001-01")).rows).toEqual([]);
      // No year 0, and no month whose end is past 9999: refused before the database reads them.
      await expect(month("0000-01")).rejects.toThrow(RangeError);
      await expect(month("9999-12")).rejects.toThrow(RangeError);
      expect((await month("9999-11")).rows).toEqual([]);
    }
  });
});

// REAL POSTGRES: the windowed read of the report (ADR-027 §2.6, acceptance cases AC-X1 to AC-X5
// of the read). Two tenants (A, B), each with its own site and agent; reads run as levyrail_app
// under a snapshot. Actions are placed in time by the owner connection, as a clock would have.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  insertPolicyVersion,
  readMonthlyReport,
  readReportWindow,
  withOrg,
  withOrgSnapshot,
} from "../src/index.js";
import { type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const d = (s: string) => new Date(`${s}T00:00:00Z`);

describePg("the windowed report read (ADR-027 §2.6, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const org = async (name: string): Promise<Tenant> => {
    const id = await createOrg(pgx.admin, `${name}${String(++n)}`);
    return withOrg(pgx.app, id, (tx) => tenant(tx, name, 8, id));
  };
  /** An action of `t` created at `at` (the owner moves the clock; no trigger is involved). */
  const at = async (t: Tenant, when: string, over = "") => {
    const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w-${String(++n)}`));
    const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `k-${String(n)}`));
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set created_at = ${when}::timestamptz ${sql.raw(over)} where id = ${a.id}::uuid`,
      );
    });
    return a.id;
  };
  const win = (t: Tenant, from: string, to: string, limit = 100) =>
    withOrgSnapshot(pgx.app, t.org, (tx) =>
      readReportWindow(tx, { from: new Date(from), to: new Date(to), limit }),
    );

  it("from is inclusive and to is exclusive; only the window's actions are counted and listed", async () => {
    const a = await org("WinA");
    const before = await at(a, "2027-03-05T11:59:59.999Z");
    const first = await at(a, "2027-03-05T12:00:00Z");
    const mid = await at(a, "2027-03-10T00:00:00Z");
    const last = await at(a, "2027-03-14T23:59:59Z");
    const edge = await at(a, "2027-03-15T00:00:00Z");
    const r = await win(a, "2027-03-05T12:00:00Z", "2027-03-15T00:00:00Z");
    expect(r.rows.map((x) => x.actionId)).toEqual([last, mid, first]);
    expect(r.rows.map((x) => x.actionId)).not.toContain(before);
    expect(r.rows.map((x) => x.actionId)).not.toContain(edge);
    expect(r.rowCount).toBe(3);
    expect(r.totals.proposed).toBe(3);
    expect(r.more).toBe(false);
    expect([r.from.toISOString(), r.to.toISOString()]).toEqual([
      "2027-03-05T12:00:00.000Z",
      "2027-03-15T00:00:00.000Z",
    ]);
  });

  it("rowCount is exact past the limit, and `more` says so", async () => {
    const a = await org("WinA");
    for (let i = 1; i <= 5; i++) await at(a, `2027-04-0${String(i)}T10:00:00Z`);
    const two = await win(a, "2027-04-01T00:00:00Z", "2027-05-01T00:00:00Z", 2);
    expect(two.rows).toHaveLength(2);
    expect(two.rowCount).toBe(5);
    expect(two.more).toBe(true);
    expect(two.rows[0]?.createdAt.toISOString()).toBe("2027-04-05T10:00:00.000Z");
    const five = await win(a, "2027-04-01T00:00:00Z", "2027-05-01T00:00:00Z", 5);
    expect([five.rows.length, five.rowCount, five.more]).toEqual([5, 5, false]);
    const big = await win(a, "2027-04-01T00:00:00Z", "2027-05-01T00:00:00Z", 50_001);
    expect([big.rows.length, big.more]).toEqual([5, false]);
  });

  it("two tenants: the window of B holds nothing of A, in rows, counts or totals", async () => {
    const [a, b] = [await org("WinA"), await org("WinB")];
    for (const t of [a, a, a]) await at(t, "2027-06-10T10:00:00Z");
    const bId = await at(b, "2027-06-10T10:00:00Z");
    const forB = await win(b, "2027-06-01T00:00:00Z", "2027-07-01T00:00:00Z");
    expect(forB.rows.map((x) => x.actionId)).toEqual([bId]);
    expect([forB.rowCount, forB.totals.proposed]).toEqual([1, 1]);
    const forA = await win(a, "2027-06-01T00:00:00Z", "2027-07-01T00:00:00Z");
    expect(forA.rowCount).toBe(3);
    expect(forA.rows.map((x) => x.actionId)).not.toContain(bId);
  });

  it("a row carries its policy version and the rules that matched; none gives null and []", async () => {
    const a = await org("WinA");
    const plain = await at(a, "2027-07-02T10:00:00Z");
    const ruled = await at(a, "2027-07-03T10:00:00Z");
    // A matched rule needs a real version (actions_policy_matched_rules_needs_version).
    await withOrg(pgx.app, a.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: a.org,
        document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
        documentHash: "a".repeat(64),
        createdByUserId: a.user,
      }),
    );
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set policy_version = 1, policy_matched_rules = array['allow-docs','tpl-wp-ask']
             where id = ${ruled}::uuid`,
      );
    });
    const r = await win(a, "2027-07-01T00:00:00Z", "2027-08-01T00:00:00Z");
    const byId = new Map(r.rows.map((x) => [x.actionId, x]));
    expect(byId.get(plain)).toMatchObject({ policyVersion: null, matchedRules: [] });
    expect(byId.get(ruled)).toMatchObject({
      policyVersion: 1,
      matchedRules: ["allow-docs", "tpl-wp-ask"],
    });
  });

  it("a bad window or limit is a RangeError, and nothing is read", async () => {
    const a = await org("WinA");
    const run = (from: Date, to: Date, limit: number) =>
      withOrgSnapshot(pgx.app, a.org, (tx) => readReportWindow(tx, { from, to, limit }));
    await expect(run(d("2027-03-05"), d("2027-03-05"), 10)).rejects.toBeInstanceOf(RangeError);
    await expect(run(d("2027-03-06"), d("2027-03-05"), 10)).rejects.toBeInstanceOf(RangeError);
    await expect(run(d("2027-03-01"), d("2027-04-02"), 10)).rejects.toBeInstanceOf(RangeError); // 32 days
    await expect(run(new Date(Number.NaN), d("2027-03-05"), 10)).rejects.toBeInstanceOf(RangeError);
    for (const bad of ["2027-03-01", 1_800_000_000_000, null, undefined])
      await expect(
        withOrgSnapshot(pgx.app, a.org, (tx) =>
          readReportWindow(tx, { from: bad as never, to: d("2027-03-05"), limit: 10 }),
        ),
      ).rejects.toBeInstanceOf(RangeError);
    for (const limit of [0, -1, 1.5, 50_002, Number.NaN])
      await expect(run(d("2027-03-01"), d("2027-03-05"), limit)).rejects.toBeInstanceOf(RangeError);
    // 31 days exactly is the largest window.
    await expect(run(d("2027-03-01"), d("2027-04-01"), 10)).resolves.toMatchObject({ rowCount: 0 });
  });

  it("the month read is the window of that month, with the same rows and `more`", async () => {
    const a = await org("WinA");
    for (let i = 1; i <= 3; i++) await at(a, `2027-09-0${String(i)}T10:00:00Z`);
    const month = await withOrgSnapshot(pgx.app, a.org, (tx) =>
      readMonthlyReport(tx, { month: "2027-09", limit: 2 }),
    );
    const window = await win(a, "2027-09-01T00:00:00Z", "2027-10-01T00:00:00Z", 2);
    expect(month.rows).toEqual(window.rows);
    expect(month.more).toBe(true);
    expect(month.totals).toEqual(window.totals);
    expect(month.budget).toBeNull(); // not the current month
    await expect(
      withOrgSnapshot(pgx.app, a.org, (tx) =>
        readMonthlyReport(tx, { month: "2027-09", limit: 1001 }),
      ),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

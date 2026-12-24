// REAL POSTGRES, ADR-037 §2: attack cases for migration 0156 (C10, independent tester; C1's own file
// covers the happy path, another org's account, malformed ids, other checks and append-only). Here:
// what `CREATE OR REPLACE` of `record_verification` must have kept (definer, search_path, who may
// execute it), hostile JSON shapes for `connector_account_id`, a run whose second check is refused
// leaves no first check behind, an account that a result names cannot be deleted, a read of
// another org's results shows nothing of the account, and the same provider object may verify in
// two orgs. Tenants A and B, each with a Notion account; A also with a Slack one.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, jobs, verificationResults, withOrg } from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
interface Held {
  jobId: string;
  claimToken: string;
  orgId: string;
  actionId: string;
}
const T1 = new Date(T0.getTime() + 1000);

describePg("0156 under attack: the reading account of a connector read (ADR-037 §2)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const notion = {} as Record<K, string>;
  let slackA = "";
  let n = 0;

  const account = async (k: K, provider: string) => {
    const id = randomUUID();
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id)
        values (${id}::uuid, ${ten[k].org}::uuid, ${provider}, ${provider}, ${`connector/${id}`}, ${ten[k].user}::uuid)`,
    );
    return id;
  };
  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.worker;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 40, org));
    }
    for (const k of ["A", "B"] as const) notion[k] = await account(k, "notion");
    slackA = await account("A", "slack");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const ready = async (k: K): Promise<Held> => {
    const t = ten[k];
    const actionId = await withOrg(app, t.org, async (tx) => {
      const name = `ra${String(++n)}`;
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      await move(tx, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
      return a.id;
    });
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      app,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    return { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
  };
  /** record_verification called as the worker, with the raw JSON of the checks. */
  const recordRaw = (k: K, job: Held, checks: unknown) =>
    withOrg(app, ten[k].org, (tx) =>
      tx.execute(
        sql`select record_verification(${job.jobId}::uuid, ${job.claimToken}::uuid, ${JSON.stringify(checks)}::jsonb, ${T1.toISOString()}::timestamptz) as r`,
      ),
    );
  const check = (over: Record<string, unknown> = {}, evidence: Record<string, unknown> = {}) => ({
    check: "connector_read",
    result: "pass",
    evidence: { provider: "notion", object_id: randomUUID(), ...evidence },
    checked_at: T1.toISOString(),
    ...over,
  });
  const rowsOf = (actionId: string) =>
    pgx.admin
      .select({ account: verificationResults.connectorAccountId })
      .from(verificationResults)
      .where(eq(verificationResults.actionId, actionId));

  it("the redefined function kept its owner's rights: definer, a pinned search_path, and only the worker may run it", async () => {
    const [f] = await queryRows<{ definer: boolean; cfg: string[] | null; owner: string }>(
      pgx.admin,
      sql`select prosecdef as definer, proconfig as cfg, pg_get_userbyid(proowner) as owner
          from pg_proc where proname = 'record_verification'`,
    );
    expect(f?.definer).toBe(true);
    expect(f?.cfg?.some((c) => c.startsWith("search_path="))).toBe(true);
    expect(f?.cfg?.join(" ")).not.toMatch(/search_path=.*\$user/);
    const can = async (role: string) =>
      (
        await queryRows<{ ok: boolean }>(
          pgx.admin,
          sql`select has_function_privilege(${role}, 'record_verification(uuid, uuid, jsonb, timestamptz)', 'execute') as ok`,
        )
      )[0]?.ok;
    expect(await can("levyrail_worker")).toBe(true);
    expect(await can("levyrail_app")).toBe(false);
    expect(await can("public")).toBe(false);
  });

  it("an account of the org but of another provider is refused when the evidence names the read's provider; nothing is recorded", async () => {
    const job = await ready("A");
    await expectDbError(
      recordRaw("A", job, [check({ connector_account_id: slackA })]),
      /^cross-tenant reference: connector_account_id/,
    );
    expect(await rowsOf(job.actionId)).toEqual([]);
  });

  it("hostile shapes of connector_account_id never reach the table: refused, or null, and the run leaves nothing", async () => {
    for (const bad of [
      5,
      true,
      ["x"],
      { a: 1 },
      "",
      " ",
      "null",
      "{}",
      `${notion.A} `,
      notion.A.slice(1),
      "0".repeat(36),
    ]) {
      const job = await ready("A");
      await expect(
        recordRaw("A", job, [check({ connector_account_id: bad })]),
        JSON.stringify(bad),
      ).rejects.toThrow();
      expect(await rowsOf(job.actionId), JSON.stringify(bad)).toEqual([]);
    }
    // null and an absent key are the same: no account
    for (const over of [{ connector_account_id: null }, {}]) {
      const job = await ready("A");
      await recordRaw("A", job, [check(over)]);
      expect(await rowsOf(job.actionId)).toEqual([{ account: null }]);
    }
    // upper case is the same uuid
    const job = await ready("A");
    await recordRaw("A", job, [check({ connector_account_id: notion.A.toUpperCase() })]);
    expect(await rowsOf(job.actionId)).toEqual([{ account: notion.A }]);
  });

  it("a run whose second check names another org's account leaves nothing, not even the first check", async () => {
    const job = await ready("A");
    await expectDbError(
      recordRaw("A", job, [
        check({ connector_account_id: notion.A }),
        check({ connector_account_id: notion.B }),
      ]),
      /cross-tenant reference: connector_account_id/,
    );
    expect(await rowsOf(job.actionId)).toEqual([]);
    // and the job is still the worker's: the same claim can record the run again
    await recordRaw("A", job, [check({ connector_account_id: notion.A })]);
    expect(await rowsOf(job.actionId)).toEqual([{ account: notion.A }]);
  });

  it("an account that a result names is never deleted (the account guard, and the key behind it), so the receipt's account never dangles", async () => {
    const own = notion.B;
    const job = await ready("B");
    await recordRaw("B", job, [check({ connector_account_id: own })]);
    await expectDbError(
      queryRows(pgx.admin, sql`delete from connector_accounts where id = ${own}::uuid`),
      /a row is never deleted/,
    );
  });

  it("another org's session reads none of an org's results, so none of its accounts", async () => {
    const job = await ready("A");
    await recordRaw("A", job, [check({ connector_account_id: notion.A })]);
    const seen = await withOrg(pgx.app, ten.B.org, (tx) =>
      tx
        .select({ account: verificationResults.connectorAccountId })
        .from(verificationResults)
        .where(eq(verificationResults.actionId, job.actionId)),
    );
    expect(seen).toEqual([]);
    const all = await withOrg(pgx.app, ten.B.org, (tx) =>
      tx.select({ a: verificationResults.connectorAccountId }).from(verificationResults),
    );
    expect(all.some((r) => r.a === notion.A)).toBe(false);
  });

  it("one provider object verifies in two orgs, and a second action of one org is still a mismatch", async () => {
    const object = randomUUID();
    const a1 = await ready("A");
    const b1 = await ready("B");
    await recordRaw("A", a1, [check({ connector_account_id: notion.A }, { object_id: object })]);
    await recordRaw("B", b1, [check({ connector_account_id: notion.B }, { object_id: object })]);
    const results = async (id: string) =>
      pgx.admin
        .select({ result: verificationResults.result })
        .from(verificationResults)
        .where(eq(verificationResults.actionId, id));
    expect(await results(a1.actionId)).toEqual([{ result: "pass" }]);
    expect(await results(b1.actionId)).toEqual([{ result: "pass" }]);
    const a2 = await ready("A");
    await recordRaw("A", a2, [check({ connector_account_id: notion.A }, { object_id: object })]);
    expect(await results(a2.actionId)).toEqual([{ result: "fail" }]);
  });
});

// REAL POSTGRES: verification_results.connector_account_id (ADR-037 §2). record_verification writes
// the account a connector read was made with; the account is of the row's own org (rule 2) and is
// set on connector_read rows only. Tenants A and B, each with an agent, a user, a site and a
// Notion account.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  jobs,
  recordVerification,
  verificationResults,
  withOrg,
} from "../src/index.js";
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

describePg("the reading account of a connector read (ADR-037 §2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.worker;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 30, org));
    }
  });
  const account = {} as Record<K, string>;
  afterAll(async () => {
    await pgx.close();
  });

  /** An action of tenant `k` brought to `execution`, as the dispatch does. */
  const actionAt = async (k: K, execution: "SUCCEEDED" | "DISPATCHING" = "SUCCEEDED") => {
    const t = ten[k];
    return withOrg(app, t.org, async (tx) => {
      const name = `rv${String(++n)}`;
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      if (execution === "SUCCEEDED")
        await move(tx, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
      return a.id;
    });
  };
  /** A job of `kind` for the action, claimed at T0 for 60 seconds. */
  const claimed = async (k: K, actionId: string, kind = "verify"): Promise<Held> => {
    const t = ten[k];
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind, actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      app,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array[${kind}])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    return { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
  };
  const ready = async (k: K) => claimed(k, await actionAt(k));
  const record = (k: K, job: Held, checks: readonly CheckOutcome[], now = T1) =>
    withOrg(app, ten[k].org, (tx) => recordVerification(tx, job, checks, now));
  const read = (
    connectorAccountId?: string,
    result: CheckOutcome["result"] = "pass",
  ): CheckOutcome => ({
    check: "connector_read",
    result,
    evidence: { provider: "notion", object_id: randomUUID() },
    checkedAt: T1,
    ...(connectorAccountId === undefined ? {} : { connectorAccountId }),
  });
  const rowsOf = (actionId: string) =>
    pgx.admin
      .select({ check: verificationResults.check, account: verificationResults.connectorAccountId })
      .from(verificationResults)
      .where(eq(verificationResults.actionId, actionId));

  beforeAll(async () => {
    for (const k of ["A", "B"] as const) {
      account[k] = randomUUID();
      await queryRows(
        pgx.admin,
        sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id)
          values (${account[k]}::uuid, ${ten[k].org}::uuid, 'notion', 'Notion', ${`connector/${account[k]}`}, ${ten[k].user}::uuid)`,
      );
    }
  });

  it("each org's connector read records its own account; a read with none keeps null", async () => {
    for (const k of ["A", "B"] as const) {
      const job = await ready(k);
      expect(await record(k, job, [read(account[k])])).not.toBe("claim_lost");
      expect(await rowsOf(job.actionId)).toEqual([
        { check: "connector_read", account: account[k] },
      ]);
      const none = await ready(k);
      expect(await record(k, none, [read()])).not.toBe("claim_lost");
      expect(await rowsOf(none.actionId)).toEqual([{ check: "connector_read", account: null }]);
    }
  });

  it("another org's account is refused, and nothing of the run is written", async () => {
    for (const [k, other] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const job = await ready(k);
      await expectDbError(
        record(k, job, [read(account[other])]),
        /cross-tenant reference: connector_account_id/,
      );
      expect(await rowsOf(job.actionId)).toEqual([]);
    }
  });

  it("a malformed or unknown account id is refused and nothing is written; a revoked account is recorded (liveness is judged at the read, ADR-037 §2)", async () => {
    const bad = await ready("A");
    await expectDbError(
      record("A", bad, [read("not-a-uuid")]),
      /invalid input syntax for type uuid/,
    );
    expect(await rowsOf(bad.actionId)).toEqual([]);
    const unknown = await ready("A");
    await expectDbError(
      record("A", unknown, [read(randomUUID())]),
      /cross-tenant reference: connector_account_id/,
    );
    expect(await rowsOf(unknown.actionId)).toEqual([]);
    const revoked = randomUUID();
    // A revoked account as stored (its guard, which refuses a revoked insert, is not the subject).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id, revoked_at, revoked_by_user_id)
          values (${revoked}::uuid, ${ten.A.org}::uuid, 'notion', 'Old', ${`connector/${revoked}`}, ${ten.A.user}::uuid, now(), ${ten.A.user}::uuid)`,
      );
    });
    const late = await ready("A");
    expect(await record("A", late, [read(revoked)])).not.toBe("claim_lost");
    expect(await rowsOf(late.actionId)).toEqual([{ check: "connector_read", account: revoked }]);
  });

  it("an account on any check but connector_read is refused, by record_verification and by a direct insert", async () => {
    const job = await ready("A");
    const onPage: CheckOutcome = {
      check: "public_url",
      result: "pass",
      addressClass: "public",
      evidence: { url: "https://alpha.example/p/1" },
      checkedAt: T1,
      connectorAccountId: account.A,
    };
    await expectDbError(record("A", job, [onPage]), /verification_results_account_connector_read/);
    const [j] = await pgx.admin.select().from(jobs).where(eq(jobs.id, job.jobId));
    await expectDbError(
      pgx.admin.insert(verificationResults).values({
        orgId: ten.A.org,
        actionId: job.actionId,
        jobId: j?.id ?? "",
        check: "rest_readback",
        result: "pass",
        evidence: {},
        checkedAt: T1,
        connectorAccountId: account.A,
      }),
      /verification_results_account_connector_read/,
    );
  });

  it("the column is append-only like the row", async () => {
    const job = await ready("B");
    await record("B", job, [read(account.B)]);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verification_results set connector_account_id = null where action_id = ${job.actionId}::uuid`,
      ),
      /append-only/,
    );
  });
});

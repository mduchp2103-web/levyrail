// REAL POSTGRES: the verifier's run records its mismatch (f8 spec §3, LEV-021). Before this,
// `recordVerificationMismatch` had no caller, so a run that proved a SUCCEEDED execution wrong
// stored no `verification_mismatches` row and no `action.verification_mismatch` outbox event.
// `recordVerification` runs as levyrail_worker (0107). Two tenants, each with its own actions
// and verify jobs; the execution's SUCCEEDED event carries the source the claim rule reads.
import { WebhookVerificationMismatch } from "@levyrail/contracts/api";
import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  actionEvents,
  actions,
  apiKeys,
  jobs,
  kekFromBytes,
  outboxEvents,
  recordVerification,
  registerWebhookEndpoint,
  verificationMismatches,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  hex,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { delegatedTenant, reportDelegated, startDelegated } from "./delegated-fixtures.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
/** An endpoint of `org` that lists the mismatch type: an event is stored only when someone listens (ADR-028 §2.2). */
async function listen(pgx: FreshPostgres, org: string): Promise<void> {
  const user = await createUser(pgx.admin, org);
  await withOrg(pgx.app, org, (tx) =>
    registerWebhookEndpoint(
      tx,
      kek,
      org,
      "https://listen.example/h",
      ["action.verification_mismatch"],
      user,
    ),
  );
}

type K = "A" | "B";
const T1 = new Date(T0.getTime() + 1000);
const rest = (result: CheckOutcome["result"]): CheckOutcome => ({
  check: "rest_readback",
  result,
  evidence: { status: "publish" },
  checkedAt: T1,
});
const page = (result: CheckOutcome["result"]): CheckOutcome => ({
  check: "public_url",
  result,
  ...(result === "pass" ? { addressClass: "public" as const } : {}),
  evidence: { url: "https://alpha.example/p/1" },
  checkedAt: T1,
});

describePg("the verifier's run records its mismatch (real Postgres)", () => {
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
      await listen(pgx, org);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /**
   * A managed action of tenant `k` whose execution ended SUCCEEDED by an event of `source`:
   * `dispatch` is Levyrail's own claim; `reconcile` is no claim (f8 spec §3).
   */
  const succeeded = async (k: K, source: "dispatch" | "reconcile" = "dispatch") => {
    const t = ten[k];
    return withOrg(app, t.org, async (tx) => {
      const name = `mm${String(++n)}`;
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      const end = (from: string, to: string, src: string) =>
        tx.insert(actionEvents).values({
          orgId: t.org,
          actionId: a.id,
          axis: "execution",
          fromStatus: from,
          toStatus: to,
          actorKind: "system",
          source: src,
          occurredAt: T0,
        });
      if (source === "reconcile") {
        await end("DISPATCHING", "UNKNOWN", "dispatch");
        await end("UNKNOWN", "SUCCEEDED", "reconcile");
      } else await end("DISPATCHING", "SUCCEEDED", "dispatch");
      return a.id;
    });
  };
  /** A verify job of the action, claimed now; then the run with these checks. */
  const verify = async (
    k: K | { org: string },
    actionId: string,
    checks: readonly CheckOutcome[],
  ) => {
    const t = typeof k === "string" ? ten[k] : k;
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      app,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
    return withOrg(app, t.org, (tx) => recordVerification(tx, job, checks, T1));
  };
  const mismatches = (actionId: string) =>
    pgx.admin
      .select()
      .from(verificationMismatches)
      .where(eq(verificationMismatches.actionId, actionId));
  const events = (actionId: string) =>
    pgx.admin
      .select()
      .from(outboxEvents)
      .where(
        and(
          sql`${outboxEvents.event}->>'type' = 'action.verification_mismatch'`,
          sql`${outboxEvents.event}->>'action_id' = ${actionId}`,
        ),
      );
  const status = async (actionId: string) =>
    (await pgx.admin.select().from(actions).where(eq(actions.id, actionId)))[0]?.verificationStatus;

  it("a FAILED run of a dispatched action stores one row and one event, in its own org only", async () => {
    const a = await succeeded("A");
    const b = await succeeded("B");
    expect(await verify("A", a, [rest("fail"), page("pass")])).toBe("FAILED");
    const [row] = await mismatches(a);
    expect(row?.orgId).toBe(ten.A.org);
    expect(row?.claimedBy).toBe("dispatch");
    expect(row?.failedChecks).toEqual(["rest_readback"]);
    const [ev] = await events(a);
    expect(ev?.orgId).toBe(ten.A.org);
    expect(ev?.event).toEqual({
      schema: "levyrail.webhook.v1",
      id: `mismatch:${a}`,
      type: "action.verification_mismatch",
      occurred_at: row?.recordedAt.toISOString(),
      action_id: a,
      claimed_by: "dispatch",
      failed_checks: ["rest_readback"],
    });
    // ADR-028 §2.3: the stored body plus the address the sender adds is the strict v1 body.
    const sent = { ...(ev?.event as object), receipt_url: `https://app.levyrail.test/actions/${a}/receipt` }; // prettier-ignore
    expect(WebhookVerificationMismatch.safeParse(sent).success).toBe(true);
    // B's action has no run yet: nothing of A's run is B's.
    expect(await mismatches(b)).toEqual([]);
    expect(await events(b)).toEqual([]);
    // B's own FAILED run, with both checks failing, is B's.
    expect(await verify("B", b, [rest("fail"), page("fail")])).toBe("FAILED");
    const [rb] = await mismatches(b);
    expect(rb?.orgId).toBe(ten.B.org);
    expect(rb?.failedChecks).toEqual(["public_url", "rest_readback"]);
    expect(await mismatches(a)).toHaveLength(1);
  });

  it("a second FAILED run keeps the first row and event; the verification itself is stored", async () => {
    const a = await succeeded("A");
    expect(await verify("A", a, [rest("fail"), page("pass")])).toBe("FAILED");
    expect(await verify("A", a, [rest("pass"), page("fail")])).toBe("FAILED");
    const rows = await mismatches(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.failedChecks).toEqual(["rest_readback"]);
    expect(await events(a)).toHaveLength(1);
    const runs = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, a), eq(actionEvents.axis, "verification")));
    expect(runs).toHaveLength(2);
  });

  it("no mismatch: a VERIFIED or UNKNOWN run, or a SUCCEEDED that was no claim (reconciled)", async () => {
    const v = await succeeded("A");
    expect(await verify("A", v, [rest("pass"), page("pass")])).toBe("VERIFIED");
    const u = await succeeded("A");
    expect(await verify("A", u, [rest("pass"), page("unknown")])).toBe("UNKNOWN");
    const r = await succeeded("B", "reconcile");
    expect(await verify("B", r, [rest("fail"), page("pass")])).toBe("FAILED");
    expect(await status(r)).toBe("FAILED");
    for (const id of [v, u, r]) {
      expect(await mismatches(id)).toEqual([]);
      expect(await events(id)).toEqual([]);
    }
  });

  it("a delegated action the agent reported succeeded and the read disproves is a `report` mismatch, per org", async () => {
    const http = (result: CheckOutcome["result"]): CheckOutcome => ({
      check: "http_check",
      result,
      ...(result === "pass" ? { addressClass: "public" as const } : {}),
      evidence: { url: "https://alpha.example/p/1" },
      checkedAt: T1,
    });
    const da = await delegatedTenant(pgx, "MmDa", 1_000_000n);
    const db = await delegatedTenant(pgx, "MmDb", 1_000_000n);
    await listen(pgx, da.org);
    await listen(pgx, db.org);
    const sa = await startDelegated(pgx.app, da, da.keys[0], { plan: ["http_check"] });
    const sb = await startDelegated(pgx.app, db, db.keys[0], { plan: ["http_check"] });
    await reportDelegated(pgx.app, sa, "succeeded");
    await reportDelegated(pgx.app, sb, "succeeded");
    expect(await verify(da, sa.action, [http("fail")])).toBe("FAILED");
    expect(await verify(db, sb.action, [http("pass")])).toBe("VERIFIED");
    const [row] = await mismatches(sa.action);
    expect([row?.orgId, row?.claimedBy, row?.failedChecks]).toEqual([da.org, "report", ["http_check"]]); // prettier-ignore
    const [ev] = await events(sa.action);
    expect([ev?.orgId, (ev?.event as { claimed_by?: string }).claimed_by]).toEqual([da.org, "report"]); // prettier-ignore
    expect(await mismatches(sb.action)).toEqual([]);
    expect(await events(sb.action)).toEqual([]);
  });

  it("a sandbox action keeps its mismatch row but stores no event; a real action of the same org stores one (ADR-014)", async () => {
    const http = (result: CheckOutcome["result"]): CheckOutcome => ({
      check: "http_check",
      result,
      ...(result === "pass" ? { addressClass: "public" as const } : {}),
      evidence: { url: "https://alpha.example/p/1" },
      checkedAt: T1,
    });
    const t = await delegatedTenant(pgx, "MmSbx", 1_000_000n);
    await listen(pgx, t.org);
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: t.org,
        prefix: "lr_test_mmsbx001",
        secretHash: hex("mm-sandbox"),
        scopes: ["actions:write"],
        agentId: t.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    const [box] = await withOrg(app, t.org, (tx) =>
      queryRows<{ id: string }>(tx, sql`select ensure_sandbox_budget('USD', 10000::numeric) as id`),
    );
    const sbx = await startDelegated(pgx.app, { ...t, budget: box?.id ?? "" }, k?.id ?? "", {
      plan: ["http_check"],
      sandbox: true,
    });
    const real = await startDelegated(pgx.app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(pgx.app, sbx, "succeeded");
    await reportDelegated(pgx.app, real, "succeeded");
    expect(await verify(t, sbx.action, [http("fail")])).toBe("FAILED");
    expect(await verify(t, real.action, [http("fail")])).toBe("FAILED");
    const [row] = await mismatches(sbx.action);
    expect([row?.orgId, row?.claimedBy, row?.failedChecks]).toEqual([t.org, "report", ["http_check"]]); // prettier-ignore
    expect(await events(sbx.action)).toEqual([]);
    expect(await mismatches(real.action)).toHaveLength(1);
    expect((await events(real.action)).map((e) => e.orgId)).toEqual([t.org]);
  });

  it("if the mismatch step fails, nothing of the run is stored and the job stays claimed (hard rule 3)", async () => {
    const a = await succeeded("A");
    // Test only: the mismatch insert of this one action raises.
    await pgx.admin.execute(
      sql.raw(`create function pg_temp_fail_mismatch() returns trigger language plpgsql as $$
        begin if new.action_id = '${a}'::uuid then raise exception 'injected'; end if; return new; end $$;
        create trigger fail_mismatch before insert on verification_mismatches
          for each row execute function pg_temp_fail_mismatch()`),
    );
    try {
      await expect(verify("A", a, [rest("fail"), page("pass")])).rejects.toThrow();
    } finally {
      await pgx.admin.execute(
        sql.raw(
          "drop trigger fail_mismatch on verification_mismatches; drop function pg_temp_fail_mismatch()",
        ),
      );
    }
    const results = await pgx.admin
      .select()
      .from(verificationResults)
      .where(eq(verificationResults.actionId, a));
    const runs = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, a), eq(actionEvents.axis, "verification")));
    const verifyJobs = await pgx.admin
      .select()
      .from(jobs)
      .where(and(eq(jobs.actionId, a), eq(jobs.kind, "verify")));
    expect([results, runs, await mismatches(a), await events(a)]).toEqual([[], [], [], []]);
    expect(verifyJobs.map((j) => j.status)).toEqual(["claimed"]);
    expect(await status(a)).not.toBe("FAILED");
  });
});

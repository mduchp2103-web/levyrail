// REAL POSTGRES. T6-6, T6-7 and T6-8: guards that hold even when a stored row is not what the code wrote
// (hard rules 4 and 6), and that no test held. The first two change a row as the database's superuser with
// the triggers off, because the append-only tables refuse it otherwise; the third writes its event past
// `record_verification`. Two tenants, each with its own site.
import type { CmsPost } from "@levyrail/contracts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  beginDispatch,
  claimJobs,
  decideApproval,
  insertPolicyVersion,
  jobs,
  openWorkflow,
  proposeAction,
  publishAttempts,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const DRAFT: CmsPost = {
  postId: "",
  status: "draft",
  version: "v1",
  title: "",
  content: "",
  link: "",
};
const cms = { readPost: () => Promise.resolve(DRAFT) };
type K = "A" | "B";
const KS = ["A", "B"] as const;

describePg("a stored row that is not what the code wrote (real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, Tenant>;
  /** A claim takes the jobs of every action that waits. */
  const claimed: Awaited<ReturnType<typeof claimJobs>> = [];
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of KS) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 12, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const inOrg = <T>(k: K, fn: (tx: Db) => Promise<T>) => withOrg(pgx.app, ten[k].org, fn);
  /** From here on the policy of `k` decides every action like this. */
  const policy = (k: K, decision: "ALLOW" | "REQUIRE_APPROVAL") =>
    inOrg(k, (tx) =>
      insertPolicyVersion(tx, {
        orgId: ten[k].org,
        document: {
          schema: "levyrail.policy.v1",
          default: "REQUIRE_APPROVAL",
          rules: [{ id: "cms", effect: decision, when: { action_type: ["cms.*"] } }],
        },
        documentHash: hex(`doc-${String(++n)}`),
        createdByUserId: ten[k].user,
      }),
    );
  /** A publish of `k`, approved where its policy asks for it, and queued. */
  async function queued(k: K, decision: "ALLOW" | "REQUIRE_APPROVAL") {
    const t = ten[k];
    const key = `t${String(++n)}`;
    const p = await inOrg(k, async (tx) => {
      const who = { orgId: t.org, agentId: t.agent };
      const w = await openWorkflow(tx, who, { idempotencyKey: key, siteId: t.site }, T0);
      return proposeAction(
        tx,
        cms,
        who,
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: "Title",
          content: "Hello",
          expiresAt: new Date(T0.getTime() + 3_600_000),
        },
        T0,
      );
    });
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, p.actionId));
    expect(a?.policyDecision).toBe(decision);
    if (decision === "REQUIRE_APPROVAL")
      await inOrg(k, (tx) =>
        decideApproval(
          tx,
          { orgId: t.org, userId: t.user },
          p.actionId,
          { decision: "approve", snapshotHash: p.snapshotHash },
          T0,
        ),
      );
    return p.actionId;
  }
  const tamper = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const { rows } = (await tx.execute(q)) as { rows: unknown[] };
      expect(rows).toHaveLength(1);
    });
  /** What the dispatch of the action answers, its two states after it, and how many attempts it has. */
  async function dispatch(k: K, actionId: string) {
    const now = new Date(T0.getTime() + 1000);
    claimed.push(...(await claimJobs(pgx.admin, now, 60, 50)));
    const job = claimed.find((j) => j.actionId === actionId);
    if (job?.kind !== "dispatch") throw new Error("no dispatch job");
    const r = await inOrg(k, (tx) => beginDispatch(tx, cms, job, now));
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, actionId));
    const tries = await pgx.admin
      .select()
      .from(publishAttempts)
      .where(eq(publishAttempts.actionId, actionId));
    return [r, a?.authorizationStatus, a?.executionStatus, tries.length];
  }
  const stopped = (reason: string) => [
    { outcome: "stopped", reason },
    "INVALIDATED",
    "NOT_STARTED",
    0,
  ];

  it("allowed by the policy alone: a snapshot with another text than the action's hash is not sent (T6-6)", async () => {
    for (const k of KS) {
      await policy(k, "ALLOW");
      const [changed, untouched] = [await queued(k, "ALLOW"), await queued(k, "ALLOW")];
      await tamper(
        sql`update action_snapshots set content = jsonb_set(content, '{content}', '"Another text"')
             where action_id = ${changed} returning id`,
      );
      expect(await dispatch(k, changed)).toEqual(stopped("content_changed"));
      expect((await dispatch(k, untouched))[0]).toMatchObject({ outcome: "dispatch" });
    }
  });

  it("an action whose recorded decision is a rejection is not sent (T6-7)", async () => {
    for (const k of KS) {
      await policy(k, "REQUIRE_APPROVAL");
      const [rejected, untouched] = [
        await queued(k, "REQUIRE_APPROVAL"),
        await queued(k, "REQUIRE_APPROVAL"),
      ];
      await tamper(
        sql`update approvals set decision = 'reject' where action_id = ${rejected} returning id`,
      );
      expect(await dispatch(k, rejected)).toEqual(stopped("approval or snapshot missing"));
      expect((await dispatch(k, untouched))[0]).toMatchObject({ outcome: "dispatch" });
    }
  });

  it("a verification event that cites its own evidence and one row more, of another action or tenant or of none, is refused (T6-8)", async () => {
    /** An action of `k` that ran, and two passing rows of its verify job. */
    const ran = async (k: K) => {
      await policy(k, "ALLOW");
      const id = await queued(k, "ALLOW");
      expect((await dispatch(k, id))[0]).toMatchObject({ outcome: "dispatch" });
      await inOrg(k, (tx) =>
        tx.insert(actionEvents).values({
          orgId: ten[k].org,
          actionId: id,
          axis: "execution",
          fromStatus: "DISPATCHING",
          toStatus: "SUCCEEDED",
          actorKind: "system",
          source: "dispatch",
          occurredAt: T0,
        }),
      );
      const rows = await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${ten[k].org}, true)`);
        const [job] = await tx
          .insert(jobs)
          .values({ orgId: ten[k].org, kind: "verify", actionId: id, runAfter: T0 })
          .returning({ id: jobs.id });
        return tx
          .insert(verificationResults)
          .values(
            ["rest_readback", "public_url"].map((check) => ({
              orgId: ten[k].org,
              actionId: id,
              jobId: job?.id ?? "",
              check,
              result: "pass",
              addressClass: check === "public_url" ? "public" : null,
              evidence: { test: true },
              checkedAt: T0,
            })),
          )
          .returning({ id: verificationResults.id });
      });
      return { id, evidence: rows.map((r) => r.id) };
    };
    const verified = (k: K, id: string, results: string[]) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${ten[k].org}, true)`);
        await tx.insert(actionEvents).values({
          orgId: ten[k].org,
          actionId: id,
          axis: "verification",
          fromStatus: "NOT_CHECKED",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verifier",
          data: { results },
          occurredAt: T0,
        });
      });
    const state = async (id: string) =>
      (await pgx.admin.select().from(actions).where(eq(actions.id, id)))[0]?.verificationStatus;

    const mine = { A: await ran("A"), B: await ran("B") };
    const sibling = { A: await ran("A"), B: await ran("B") };
    for (const k of KS) {
      const { id, evidence } = mine[k];
      const more = [
        sibling[k].evidence[0],
        mine[k === "A" ? "B" : "A"].evidence[0],
        "00000000-0000-4000-8000-000000000000",
      ];
      for (const foreign of more) {
        await expectDbError(
          verified(k, id, [...evidence, foreign ?? ""]),
          /is not supported by its evidence rows/,
        );
        expect(await state(id)).toBe("NOT_CHECKED");
      }
      await verified(k, id, evidence);
      expect(await state(id)).toBe("VERIFIED");
    }
  });
});

// REAL POSTGRES: an action its org's policy allowed runs with no person involved (LEV-012 A6.2,
// spec-policy-wiring §5 test 2; ADR-008 §2.4, §5.2). Two tenants with one site each: A has an
// ALLOW policy, B has none. The worker dispatches A's action — one write — and never B's.
import {
  type Db,
  approvals,
  insertPolicyVersion,
  openWorkflow,
  proposeAction,
  publishAttempts,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { envCredentialResolver, runLoop, siteCms } from "../src/index.js";
import { T0, type Tenant, hex, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

describePg("the worker runs a policy-allowed action (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  const memory = new MemoryCms();

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 4, org));
    }
    await withOrg(app, ten.A.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: ten.A.org,
        document: {
          schema: "levyrail.policy.v1",
          default: "REQUIRE_APPROVAL",
          rules: [{ id: "allow-cms", effect: "ALLOW", when: { action_type: ["cms.*"] } }],
        },
        documentHash: hex("policy-a"),
        createdByUserId: ten.A.user,
      }),
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  const propose = (t: Tenant, key: string) =>
    withOrg(app, t.org, async (tx) => {
      const p = { orgId: t.org, agentId: t.agent };
      const w = await openWorkflow(tx, p, { idempotencyKey: key, siteId: t.site }, T0);
      return proposeAction(
        tx,
        memory,
        p,
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: `T ${key}`,
          content: `B ${key}`,
          expiresAt: new Date(T0.getTime() + 3_600_000),
        },
        T0,
      );
    });
  const status = async (id: string) =>
    (
      await queryRows<{ a: string; e: string }>(
        pgx.admin,
        sql`select authorization_status as a, execution_status as e from actions where id = ${id}`,
      )
    )[0];

  it("A's allowed action is published once with no approval; B's pending action is not touched", async () => {
    const a = await propose(ten.A, "allowed");
    const b = await propose(ten.B, "pending");
    expect([a.decision, b.decision]).toEqual(["ALLOW", "REQUIRE_APPROVAL"]);

    const cms = siteCms(envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO: "tech:pw" }), () => memory);
    const stop = new AbortController();
    let polls = 0;
    await runLoop(
      { db: app, reader: cms, writer: cms, now: () => new Date(T0.getTime() + 60_000) },
      { leaseSeconds: 60, pollMs: 5, batch: 10 },
      stop.signal,
      async (_ms, signal) => {
        // Stops when A's action has succeeded, and after a few more polls for B's sake.
        if ((await status(a.actionId))?.e === "SUCCEEDED" && ++polls >= 3) stop.abort();
        if (!signal.aborted) await new Promise((r) => setTimeout(r, 1));
      },
    );
    expect(await status(a.actionId)).toEqual({ a: "AUTHORIZED", e: "SUCCEEDED" });
    expect(await status(b.actionId)).toEqual({ a: "PENDING", e: "NOT_STARTED" });
    expect(memory.writes).toBe(1);
    const attempts = await pgx.admin.select().from(publishAttempts);
    expect(attempts.map((x) => x.actionId)).toEqual([a.actionId]);
    expect(
      await pgx.admin.select().from(approvals).where(eq(approvals.actionId, a.actionId)),
    ).toHaveLength(0);
  });
});

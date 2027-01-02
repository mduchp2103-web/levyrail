// REAL POSTGRES: the receipt of an action that a since erased member approved (ADR-017a §2.7a). The
// org belongs to someone else, so its receipt keeps every field; only the approver's name changes.
import { randomUUID } from "node:crypto";
import {
  actionEvents,
  actions,
  approvals,
  costReservations,
  issueExecutionToken,
  modelOperations,
  reportExecutionResult,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { T0, hex } from "../../db/test/action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "../../db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../db/test/pg.js";
import { buildReceipt } from "../src/index.js";

describePg("the receipt of an action approved by an erased member (real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<"A" | "B", { t: DelegatedTenant; action: string; external: string }>;

  /**
   * A delegated action with its operation and hold, approved by a person (the event's actor, which
   * the receipt's contract asks for), dispatched and reported with `external`.
   */
  const reported = (t: DelegatedTenant, k: string, external: string) =>
    withOrg(pgx.app, t.org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          type: "http.request",
          agentId: t.agent,
          apiKeyId: t.keys[0],
          idempotencyKey: k,
          fingerprint: hex(k),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${k}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: t.org,
          kind: "action",
          actionId: a.id,
          currency: "USD",
          costCapMicros: 1_000n,
        }) // prettier-ignore
        .returning();
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: op?.id ?? "",
        amountMicros: 1_000n,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await tx.insert(approvals).values({
        orgId: t.org,
        actionId: a.id,
        decision: "approve",
        approverUserId: t.user,
        snapshotHash: a.snapshotHash,
        decidedAt: T0,
      });
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: a.id,
        axis: "authorization",
        fromStatus: "PENDING",
        toStatus: "AUTHORIZED",
        actorKind: "user",
        actorId: t.user,
        source: "api",
        occurredAt: T0,
      });
      const tokenId = crypto.randomUUID();
      const tokenHash = hex(`token:${k}`);
      await issueExecutionToken(tx, {
        actionId: a.id,
        tokenId,
        apiKeyId: t.keys[0],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${k}`,
      });
      await reportExecutionResult(tx, {
        actionId: a.id,
        tokenId,
        tokenHash,
        apiKeyId: t.keys[0],
        outcome: "succeeded",
        externalActionId: external,
        cost: { state: "unknown" },
        idempotencyKey: `report-${k}`,
        fingerprint: hex(`body:${k}`),
      });
      return a.id;
    });

  const receipt = (k: "A" | "B") =>
    withOrg(pgx.app, ten[k].t.org, (tx) => buildReceipt(tx, ten[k].t.org, ten[k].action, "EUR"));

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Receipt${k}`, 1_000_000n);
      const external = `order-${k.toLowerCase()}`;
      ten[k] = { t, action: await reported(t, external, external), external };
    }
  });
  afterAll(async () => pgx.close());

  it("keeps the approval and every other field; only the name reads as erased", async () => {
    const { org, user } = ten.A.t;
    // The account is another person's, who is an owner of the org too; the approver is a member.
    await queryRows(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${randomUUID()}@example.test`}) returning id),
               u as (insert into users (id, org_id, display_name, person_id)
                     select gen_random_uuid(), ${org}::uuid, 'Holder', p.id from p)
          update organizations set kind = 'platform', holder_person_id = (select id from p) where id = ${org}::uuid`,
    );
    const before = { A: await receipt("A"), B: await receipt("B") };
    expect(before.A.authorization.approval?.approver.display_name).toBe("Approver");
    // Work asked for with an agent's key does not hold the erasure of a member up.
    await queryRows(
      pgx.admin,
      sql`select * from erase_account((select person_id from users where id = ${user}::uuid), 'operator one', 'request', false)`,
    );
    const approval = before.A.authorization.approval;
    if (!approval) throw new Error("no approval");
    expect(await receipt("A")).toEqual({
      ...before.A,
      authorization: {
        ...before.A.authorization,
        approval: {
          ...approval,
          approver: { ...approval.approver, display_name: "Erased account" },
        },
      },
    });
    expect(await receipt("B")).toEqual(before.B);
  });
});

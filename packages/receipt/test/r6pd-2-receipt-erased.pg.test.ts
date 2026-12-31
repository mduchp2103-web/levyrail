// REAL POSTGRES, R6PD-2 group 1 (ADR-010 §2.11): the external_action_id an agent reported is its own
// string, so the receipt of an erased org reads it null, not the stored tombstone. A real erasure
// (lock_account, erase_account) of one of two orgs; the other org's receipt keeps its id.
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

describePg("report.external_action_id of an erased org's receipt (real Postgres)", () => {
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
      // The receipt's contract takes printable ASCII with no space.
      const external = `refund-for-jane-${k.toLowerCase()}@example.com`;
      ten[k] = { t, action: await reported(t, `order-${k}`, external), external };
    }
  });
  afterAll(async () => pgx.close());

  it("reads the reported id before the erasure and null after; the other org keeps its id", async () => {
    for (const k of ["A", "B"] as const)
      expect((await receipt(k)).execution.report?.external_action_id).toBe(ten[k].external);

    const org = ten.A.t.org;
    // Open work holds an erasure up; setup only, with the triggers off.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update jobs set status = 'done' where org_id = ${org}::uuid and status in ('queued', 'claimed')`,
      );
    });
    // The tenant's own user when it has a person: a second one would share the account.
    const [own] = await queryRows<{ person: string }>(
      pgx.admin,
      sql`select person_id::text as person from users
           where org_id = ${org}::uuid and person_id is not null order by id limit 1`,
    );
    const [made] =
      own !== undefined
        ? [own]
        : await queryRows<{ person: string }>(
            pgx.admin,
            sql`with p as (insert into people (id, email)
                         values (gen_random_uuid(), ${`owner-${randomUUID()}@example.test`}) returning id)
              insert into users (id, org_id, display_name, person_id)
              select gen_random_uuid(), ${org}::uuid, 'owner', p.id from p
              returning person_id::text as person`,
          );
    await queryRows(
      pgx.admin,
      sql`select lock_account(${org}::uuid, 'operator one', 'erasure request')`,
    );
    await queryRows(
      pgx.admin,
      sql`select * from erase_account(${made?.person ?? ""}::uuid, 'operator one', 'request', false)`,
    );

    // The stored value is the tombstone, so the null below is the receipt's own doing.
    const [stored] = await queryRows<{ id: string; x: string }>(
      pgx.admin,
      sql`select id::text, external_action_id as x from execution_reports where org_id = ${org}::uuid`,
    );
    expect(stored?.x).toBe(`erased:${stored?.id}`);
    const a = await receipt("A");
    expect(a.execution.report).not.toBeNull();
    expect(a.execution.report?.external_action_id).toBeNull();
    expect(JSON.stringify(a)).not.toContain(ten.A.external);
    expect((await receipt("B")).execution.report?.external_action_id).toBe(ten.B.external);
  });
});

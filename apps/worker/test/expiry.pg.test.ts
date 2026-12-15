// REAL POSTGRES: the worker runs the two delegated-mode job kinds (LEV-012 S5b, spec §7.2 items
// 8 and 9; ADR-007 §2.4). Two tenants, one site each. The jobs are database work only: the CMS
// in the deps is never called. The worker's clock (2027) is ahead of the database's: the jobs
// are handed out, and the database clock decides what is due.
import {
  type Db,
  actions,
  apiKeys,
  budgets,
  costReservations,
  issueExecutionToken,
  jobs,
  modelOperations,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type WorkerDeps,
  WORKER_KINDS,
  envCredentialResolver,
  siteCms,
  tick,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  authorize,
  hex,
  tenant,
} from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

type K = "A" | "B";

describePg("token and action expiry in the worker (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
  const memory = new MemoryCms();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      const [key] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: org,
          prefix: `lr_test_wx0000${k.toLowerCase()}1`,
          secretHash: hex(`key:${k}`),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning({ id: apiKeys.id });
      ten[k] = { ...t, budget: b?.id ?? "", key: key?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const deps = (now: Date): WorkerDeps => {
    const cms = siteCms(envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO: "tech:pw" }), () => memory);
    return { db: app, reader: cms, writer: cms, now: () => now };
  };
  /** A delegated action with its hold; approved unless told otherwise. */
  const delegated = (k: K, expiresAt: Date, approve = true) =>
    withOrg(app, ten[k].org, async (tx) => {
      const name = `w${String(++n)}`;
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          type: "http.request",
          agentId: ten[k].agent,
          apiKeyId: ten[k].key,
          idempotencyKey: name,
          fingerprint: hex(name),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${name}`),
          expiresAt,
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          kind: "action",
          actionId: a.id,
          currency: "USD",
          costCapMicros: 1_000n,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: 1_000n,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      if (approve) await authorize(tx, ten[k], a);
      return a.id;
    });
  const issue = (k: K, actionId: string, seconds: number) =>
    withOrg(app, ten[k].org, (tx) =>
      issueExecutionToken(tx, {
        actionId,
        tokenId: crypto.randomUUID(),
        apiKeyId: ten[k].key,
        kid: "k1",
        tokenHash: hex(`token:${actionId}`),
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + seconds * 1000),
        idempotencyKey: `idem:${actionId}`,
      }),
    );
  const state = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    const [r] = await pgx.admin
      .select({ status: costReservations.status })
      .from(costReservations)
      .innerJoin(modelOperations, eq(modelOperations.id, costReservations.operationId))
      .where(eq(modelOperations.actionId, id));
    const js = await pgx.admin.select().from(jobs).where(eq(jobs.actionId, id));
    return `${a?.authorizationStatus ?? "?"}/${a?.executionStatus ?? "?"} hold ${r?.status ?? "?"} jobs ${js
      .filter((j) => j.kind !== "receipt_sign" && j.kind !== "receipt_resign")
      .map((j) => `${j.kind}:${j.status}`)
      .sort()
      .join(",")}`;
  };
  const results = (out: Awaited<ReturnType<typeof tick>>, id: string) =>
    out.filter((o) => o.job.actionId === id).map((o) => `${o.job.kind}:${o.result}`);

  it("a worker claims token_expiry and expire jobs by default", () => {
    expect(WORKER_KINDS).toEqual(expect.arrayContaining(["token_expiry", "expire"]));
  });

  it("an expired token ends UNKNOWN and an unexecuted action EXPIRED, per tenant; what is not due is left open", async () => {
    const soon = () => new Date(Date.now() + 1_500);
    const day = new Date(Date.now() + 86_400_000);
    const tokenA = await delegated("A", day);
    const tokenB = await delegated("B", day);
    const liveB = await delegated("B", day);
    const idleA = await delegated("A", soon());
    const idleB = await delegated("B", soon(), false);
    const laterA = await delegated("A", day);
    await issue("A", tokenA, 2);
    await issue("B", tokenB, 2);
    await issue("B", liveB, 300);
    for (const [k, id] of [
      ["A", idleA],
      ["B", idleB],
      ["A", laterA],
    ] as const)
      await withOrg(app, ten[k].org, (tx) =>
        tx.insert(jobs).values({ orgId: ten[k].org, kind: "expire", actionId: id, runAfter: T0 }),
      );
    await new Promise((r) => setTimeout(r, 3_100));
    const first = await tick(deps(new Date(T0.getTime() + 60_000)), 60, 50);
    expect(results(first, tokenA)).toEqual(["token_expiry:expired"]);
    expect(results(first, tokenB)).toEqual(["token_expiry:expired"]);
    expect(results(first, liveB)).toEqual(["token_expiry:not_due"]);
    expect(results(first, idleA)).toEqual(["expire:expired"]);
    expect(results(first, idleB)).toEqual(["expire:expired"]);
    expect(results(first, laterA)).toEqual(["expire:not_due"]);
    expect(await state(tokenA)).toBe("AUTHORIZED/UNKNOWN hold PENDING jobs token_expiry:done");
    expect(await state(tokenB)).toBe("AUTHORIZED/UNKNOWN hold PENDING jobs token_expiry:done");
    expect(await state(liveB)).toBe(
      "AUTHORIZED/DISPATCHING hold PENDING jobs token_expiry:claimed",
    );
    expect(await state(idleA)).toBe("EXPIRED/NOT_STARTED hold RELEASED jobs expire:done");
    expect(await state(idleB)).toBe("EXPIRED/NOT_STARTED hold RELEASED jobs expire:done");
    expect(await state(laterA)).toBe("AUTHORIZED/NOT_STARTED hold RESERVED jobs expire:claimed");
    // The next poll after the lease: the open jobs come back, and nothing is written twice.
    const second = await tick(deps(new Date(T0.getTime() + 180_000)), 60, 50);
    expect(results(second, liveB)).toEqual(["token_expiry:not_due"]);
    expect(results(second, laterA)).toEqual(["expire:not_due"]);
    expect(second.filter((o) => [tokenA, tokenB, idleA, idleB].includes(o.job.actionId))).toEqual(
      [],
    );
    expect(memory.writes).toBe(0);
  });
});

// REAL POSTGRES, F12-3 and ADR-006 §7.2 item 6 (migration 0189): receipt_publishable, read again
// at every public read, is false for an action a VERIFIED undo has reversed, and for an
// `http.request` whose snapshot declares an http_check that is not eligible. Two tenants each.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actionSnapshots,
  actions,
  costReservations,
  issueExecutionToken,
  jobs,
  modelOperations,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0, authorize, hex } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("F12-3 and ADR-006 A1 item 6: receipt_publishable (0189, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `PfA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `PfB${k}`, 1_000_000n),
    ];
  };
  const delegated = async (t: DelegatedTenant) => {
    const s = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(app, s, "succeeded");
    return s.action;
  };
  /** A delegated undo of `of`, reported `succeeded`: `startDelegated` with the undo link. */
  const undoOf = async (t: DelegatedTenant, of: string) => {
    const name = `u${String(++n)}`;
    const id = await withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          type: "http.request",
          agentId: t.agent,
          apiKeyId: t.keys[0],
          idempotencyKey: name,
          fingerprint: hex(name),
          targetKind: "generic",
          executionMode: "delegated",
          plannedChecks: ["http_check"],
          undoesActionId: of,
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${name}`),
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
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: op?.id ?? "",
        amountMicros: 1_000n,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await authorize(tx, t, a);
      return a.id;
    });
    const s = {
      org: t.org,
      key: t.keys[0],
      action: id,
      op: "",
      tokenId: crypto.randomUUID(),
      tokenHash: hex(`token:${name}`),
    };
    await withOrg(app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: id,
        tokenId: s.tokenId,
        apiKeyId: s.key,
        kid: "k1",
        tokenHash: s.tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${name}`,
      }),
    );
    await reportDelegated(app, s, "succeeded");
    return id;
  };
  /** One passing public http_check and its VERIFIED event, as `recordVerification` writes them. */
  const verified = (t: DelegatedTenant, actionId: string) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 })
        .returning();
      const stored = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId,
          jobId: job?.id ?? "",
          check: "http_check",
          result: "pass",
          addressClass: "public",
          evidence: {},
          checkedAt: T0,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: stored.map((r) => r.id) },
        occurredAt: T0,
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
  const publishable = async (actionId: string) =>
    (
      await queryRows<{ p: boolean }>(
        pgx.admin,
        sql`select receipt_publishable(${actionId}::uuid) as p`,
      )
    )[0]?.p;
  /** The approved snapshot of an `http.request` whose check is `check`. */
  const snapshot = async (t: DelegatedTenant, actionId: string, check: Record<string, unknown>) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, actionId));
    await pgx.admin.insert(actionSnapshots).values({
      orgId: t.org,
      actionId,
      schemaVersion: "levyrail.action.v1",
      content: {
        schema: "levyrail.action.v1",
        payload: {
          method: "POST",
          url: "https://shop.example.com/v1/orders",
          summary: "Create order",
          verification: { check: "http_check", ...check },
        },
      },
      hash: a?.snapshotHash ?? "",
    });
  };

  it("an action reversed by a VERIFIED undo is no longer publishable; another org's is", async () => {
    const [a, b] = await pair();
    const done = { A: await delegated(a), B: await delegated(b) };
    await verified(a, done.A);
    await verified(b, done.B);
    expect(await publishable(done.A)).toBe(true);
    // An undo of A's action, reported but not verified: nothing changes yet.
    const undo = await undoOf(a, done.A);
    expect(await publishable(done.A)).toBe(true);
    // The undo is VERIFIED: the action it reversed is no longer published as done.
    await verified(a, undo);
    expect(await publishable(done.A)).toBe(false);
    expect(await publishable(done.B)).toBe(true);
  });

  it.each([
    [
      "on another host",
      { url: "https://status.example.org/ok", expect: { status: 200, body_contains: "x" } },
      false,
    ],
    ["status only", { url: "https://shop.example.com/orders/1", expect: { status: 200 } }, false],
    [
      "on another port",
      {
        url: "https://shop.example.com:8443/orders/1",
        expect: { status: 200, body_contains: "x" },
      },
      false,
    ],
    [
      "eligible",
      { url: "https://shop.example.com/orders/1", expect: { status: 200, body_contains: "x" } },
      true,
    ],
    [
      "eligible, trailing dot",
      {
        url: "https://shop.example.com./orders/1",
        expect: { status: 200, body_sha256: "a".repeat(64) },
      },
      true,
    ],
  ] as const)(
    "a VERIFIED http.request whose check is %s: publishable %s",
    async (_what, check, ok) => {
      const [a, b] = await pair();
      for (const t of [a, b]) {
        const id = await delegated(t);
        await snapshot(t, id, check);
        await verified(t, id);
        expect(await publishable(id)).toBe(ok);
      }
    },
  );
});

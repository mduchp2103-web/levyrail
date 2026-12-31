// REAL POSTGRES: ADR-004e §4. At a full budget one hold of 0 may be open, and one may
// wait for its outcome. Two orgs, each with its budget and an agent with two keys.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { issueExecutionToken, releaseHold, withOrg } from "../src/index.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const LIMIT = 250_000n;

describePg("a zero estimate at a full budget (ADR-004e, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const org = (limit: bigint) => delegatedTenant(pgx, `zero-${String(++n)}`, limit);
  const metered = (micros: bigint) => ({
    state: "reported" as const,
    items: [
      {
        provider: "agent",
        providerRequestId: `r-${String(++n)}`,
        amountMicros: micros.toString(),
      },
    ],
  });
  /** A hold of `cap` micro-units, with no token. */
  const hold = (t: DelegatedTenant, cap = 0n, key: 0 | 1 = 0) =>
    startDelegated(pgx.app, t, t.keys[key], { cap, token: false });
  /** Spends `micros` of the budget: one action that reports exactly its hold. */
  const spend = async (t: DelegatedTenant, micros: bigint) => {
    const a = await startDelegated(pgx.app, t, t.keys[0], { cap: micros });
    await reportDelegated(pgx.app, a, "succeeded", metered(micros));
  };
  const token = async (s: StartedAction) => {
    await withOrg(pgx.app, s.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        apiKeyId: s.key,
        kid: "k1",
        tokenHash: s.tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${s.action}`,
      }),
    );
  };
  const refusedToken = (s: StartedAction) =>
    expect(token(s)).rejects.toMatchObject({
      code: "action_not_executable",
      detail: "budget_full",
    });
  const count = async (
    t: DelegatedTenant,
    table: "actions" | "cost_reservations" | "execution_tokens",
  ) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from ${sql.identifier(table)} where org_id = ${t.org}::uuid`,
      )
    )[0]?.n;
  const spent = async (t: DelegatedTenant) =>
    (
      await queryRows<{ s: string; blocked: boolean }>(
        pgx.admin,
        sql`select (select sum(spent_num / spent_den)::text from budget_spent_months m where m.budget_id = b.id) as s,
                   b.blocked_at is not null as blocked from budgets b where b.id = ${t.budget}::uuid`,
      )
    )[0];

  it("two at once at a full budget: one is held, the other writes nothing; the other org has its own place", async () => {
    const [A, B] = [await org(LIMIT), await org(LIMIT)];
    await Promise.all([spend(A, LIMIT), spend(B, LIMIT)]);
    const two = await Promise.allSettled([hold(A, 0n, 0), hold(A, 0n, 1)]);
    expect(two.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expectDbError(hold(A), /budget_exceeded/);
    expect([await count(A, "actions"), await count(A, "cost_reservations")]).toEqual([2, 2]);
    await hold(B);
    await expectDbError(hold(B), /budget_exceeded/);
  });

  it("over the limit the first one is refused too, as before", async () => {
    const A = await org(LIMIT);
    await spend(A, LIMIT);
    await pgx.admin.execute(
      sql`update budgets set limit_micros = ${LIMIT - 1n} where id = ${A.budget}::uuid`,
    );
    await expectDbError(hold(A), /budget_exceeded/);
  });

  it("the place is free again when the hold is released, past its time, or metered at 0; not while it is pending", async () => {
    const A = await org(LIMIT);
    await spend(A, LIMIT);
    const released = await hold(A);
    await withOrg(pgx.app, A.org, (tx) => releaseHold(tx, released.op, "cancelled"));
    const lapsed = await hold(A);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update cost_reservations set created_at = created_at - interval '2 hours',
        expires_at = expires_at - interval '2 hours' where operation_id = ${lapsed.op}::uuid`);
    });
    const free = await startDelegated(pgx.app, A, A.keys[0], { cap: 0n });
    await expectDbError(hold(A), /budget_exceeded/);
    await reportDelegated(pgx.app, free, "succeeded", { state: "reported", items: [] });
    const open = await startDelegated(pgx.app, A, A.keys[0], { cap: 0n });
    await reportDelegated(pgx.app, open, "succeeded"); // cost unknown: still pending
    await expectDbError(hold(A), /budget_exceeded/);
  });

  it("holds taken while there was room: at the full budget one token is out at a time", async () => {
    const [A, B] = [await org(LIMIT), await org(LIMIT)];
    await Promise.all([spend(A, LIMIT - 1n), spend(B, LIMIT - 1n)]);
    const zeros = [await hold(A), await hold(A, 0n, 1), await hold(A)] as const;
    const other = [await hold(B), await hold(B)] as const;
    await hold(A, 1n);
    const tokens = await count(A, "execution_tokens");
    // Two at once: the budget's row lets one through.
    const two = await Promise.allSettled([token(zeros[0]), token(zeros[1])]);
    expect(two.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [won, lost] = two[0].status === "fulfilled" ? zeros : [zeros[1], zeros[0]];
    await refusedToken(lost);
    await refusedToken(zeros[2]);
    expect(await count(A, "execution_tokens")).toBe((tokens ?? 0) + 1);
    // B has a micro-unit of room left, so its tokens pass.
    await token(other[0]);
    await token(other[1]);
    // One report past the limit, and the block refuses the rest.
    await reportDelegated(pgx.app, won, "succeeded", metered(900_000n));
    expect(await spent(A)).toMatchObject({ blocked: true });
    expect(BigInt((await spent(A))?.s.split(".")[0] ?? "0")).toBe(1_149_999n);
    await expect(token(lost)).rejects.toMatchObject({ code: "budget_blocked" });
    expect(await spent(B)).toMatchObject({ blocked: false });
  });

  it("a budget with room takes any number; a budget of 0 takes one", async () => {
    const A = await org(LIMIT);
    await Promise.all(
      [0, 1, 0].map((k) => startDelegated(pgx.app, A, A.keys[k as 0 | 1], { cap: 0n })),
    );
    const Z = await org(0n);
    const one = await startDelegated(pgx.app, Z, Z.keys[0], { cap: 0n });
    await expectDbError(hold(Z), /budget_exceeded/);
    await reportDelegated(pgx.app, one, "succeeded", { state: "reported", items: [] });
    await hold(Z);
  });

  it("a snapshot from before the other token does not miss it", async () => {
    const A = await org(LIMIT);
    await spend(A, LIMIT - 1n);
    const [one, two] = [await hold(A), await hold(A)];
    await hold(A, 1n);
    const late = pgx.app.transaction(
      async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${A.org}, true)`);
        await tx.execute(sql`select count(*) from budgets`); // the snapshot
        await token(one);
        await tx.execute(sql`select start_call(${two.op}::uuid)`);
      },
      { isolationLevel: "repeatable read" },
    );
    await expectDbError(late, /could not serialize/);
  });
});

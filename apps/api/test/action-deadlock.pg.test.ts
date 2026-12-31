// F14-9 (audit, round 3): two transactions of one org that wait for each other. PostgreSQL ends one of
// them (`40P01`) and rolls it back whole, so a proposal, a decision, a cancel and a token answer the retryable
// `503 service_unavailable` with `Retry-After`, and the same request goes through a moment later.
// Before, each was a `500`. A real deadlock each time: another session holds one row, waits until the
// request waits for it, then asks for a row the request holds. Two orgs: the other org is untouched.
import { loadTokenKeys } from "@levyrail/actions-core";
import { cancelActionOutcome, createApiKey, insertPolicyVersion, withOrg } from "@levyrail/db";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DelegatedTenant, delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js"; // prettier-ignore
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../../packages/db/test/pg.js"; // prettier-ignore
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, call } from "./actions-harness.js";

type Ten = DelegatedTenant & { agentKey: string; humanKey: string };

describePg("a deadlock is 503, nothing written (F14-9, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let a: Ten;
  let b: Ten;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      tokenKeys: loadTokenKeys({
        LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 7).toString("base64url")}`,
        LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
      }),
    });
    const make = async (label: string): Promise<Ten> => {
      const t = await delegatedTenant(pgx, label, 1_000_000n, { personOwner: true });
      const agent = await createApiKey(pgx.admin, t.org, ["actions:write"], { pepper: PEPPER, agentId: t.agent }); // prettier-ignore
      const human = await createApiKey(pgx.admin, t.org, ["approvals:decide"], { pepper: PEPPER, userId: t.user }); // prettier-ignore
      return { ...t, agentKey: agent.key, humanKey: human.key };
    };
    a = await make("deadlock-A");
    b = await make("deadlock-B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const propose = (t: Ten, idem: string) =>
    call(app, "POST", "/v1/actions", t.agentKey, {
      type: "custom.send_note",
      payload: { text: idem },
      estimate: { amount_micros: "10", currency: "USD" },
      expires_at: new Date(Date.now() + HOUR).toISOString(),
    }, idem); // prettier-ignore
  const proposed = async (t: Ten) => {
    const r = await propose(t, `p-${String(++n)}`);
    return (await r.json()) as { action_id: string; snapshot_hash: string };
  };
  const decide = (t: Ten, p: { action_id: string; snapshot_hash: string }) =>
    call(app, "POST", `/v1/approvals/${p.action_id}/decision`, t.humanKey, {
      decision: "approve",
      snapshot_hash: p.snapshot_hash,
    });
  const token = (t: Ten, id: string) =>
    call(app, "POST", `/v1/actions/${id}/execution-token`, t.agentKey, {}, `t-${id}`);
  const publish = (t: Ten, effect: string) =>
    withOrg(pgx.app, t.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: t.org,
        document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [{ id: "r", effect, when: { action_type: ["custom.*"] } }] }, // prettier-ignore
        documentHash: "a".repeat(64),
        createdByUserId: t.user,
      }),
    );
  const waiting = async () =>
    (await queryRows<{ c: number }>(pgx.admin, sql`select count(*)::int as c from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`))[0]?.c ?? 0; // prettier-ignore

  /** `request` with `held` locked by another session, which then asks for `wanted`: a deadlock that the request loses. */
  const crossed = async (held: SQL, wanted: SQL, request: () => Response | Promise<Response>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '60s'`); // the request finds the deadlock first
      await tx.execute(held);
      const answer = Promise.resolve(request());
      const early = answer.then(async (r) => {
        throw new Error(`the request did not wait: ${String(r.status)} ${await r.clone().text()}`);
      });
      const blocked = async () => {
        while ((await waiting()) === 0) await new Promise((r) => setTimeout(r, 10));
      };
      await Promise.race([blocked(), early]);
      await tx.execute(wanted);
      return answer;
    });
  const busy = async (r: Response) => {
    expect([r.status, r.headers.get("retry-after")]).toEqual([503, "1"]);
    expect(await r.json()).toMatchObject({ code: "service_unavailable" });
  };
  const budgetRow = (t: Ten) => sql`select 1 from budgets where org_id = ${t.org}::uuid for update`;
  const actionRow = (id: string) => sql`select 1 from actions where id = ${id}::uuid for update`;
  const count = async (t: Ten) =>
    (await queryRows<{ c: number }>(pgx.admin, sql`select count(*)::int as c from actions where org_id = ${t.org}::uuid`))[0]?.c; // prettier-ignore

  it("a proposal", async () => {
    await publish(a, "ALLOW");
    await publish(b, "ALLOW");
    await proposed(a); // the day's usage row exists
    const before = await count(a);
    const usage = sql`select 1 from org_daily_usage where org_id = ${a.org}::uuid for update`;
    await busy(await crossed(budgetRow(a), usage, () => propose(a, "again")));
    expect(await count(a)).toBe(before);
    expect((await propose(b, "again")).status).toBe(201);
    expect((await propose(a, "again")).status).toBe(201);
  });

  it("a decision", async () => {
    await publish(a, "REQUIRE_APPROVAL");
    const p = await proposed(a);
    const org = sql`select 1 from organizations where id = ${a.org}::uuid for update`;
    await busy(await crossed(org, actionRow(p.action_id), () => decide(a, p)));
    expect(await queryRows(pgx.admin, sql`select 1 from approvals where action_id = ${p.action_id}::uuid`)).toEqual([]); // prettier-ignore
    expect((await decide(a, p)).status).toBe(201);
  });

  it("a token", async () => {
    await publish(a, "ALLOW");
    const p = await proposed(a);
    await busy(await crossed(budgetRow(a), actionRow(p.action_id), () => token(a, p.action_id)));
    expect(await queryRows(pgx.admin, sql`select 1 from execution_tokens where action_id = ${p.action_id}::uuid`)).toEqual([]); // prettier-ignore
    expect((await token(a, p.action_id)).status).toBe(201);
  });

  it("a decision and a cancel that the database stops while they wait for the action's lock", async () => {
    await publish(a, "REQUIRE_APPROVAL");
    const p = await proposed(a);
    const cancel = () =>
      call(app, "POST", `/v1/actions/${p.action_id}/cancel`, a.agentKey, {}, "cancel");
    for (const request of [() => decide(a, p), cancel]) {
      const stop = new Error("the holder rolls back");
      let answer: Promise<Response> | undefined;
      // The holder: a cancel of the same action, not committed yet.
      const held = withOrg(pgx.app, a.org, async (tx) => {
        await cancelActionOutcome(tx, { orgId: a.org, agentId: a.agent }, p.action_id, new Date(), null); // prettier-ignore
        answer = Promise.resolve(request());
        while ((await waiting()) === 0) await new Promise((r) => setTimeout(r, 10));
        // What a statement or lock timeout does: the waiting statement ends, its transaction with it.
        await pgx.admin.execute(sql`select pg_cancel_backend(pid) from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`); // prettier-ignore
        await answer;
        throw stop;
      });
      await expect(held).rejects.toBe(stop);
      await busy((await answer) as Response);
    }
    expect((await decide(a, p)).status).toBe(201);
  });

  it("an undo: a transaction the database could not order", async () => {
    const p = await proposed(a);
    const failing = createApp({
      db: new Proxy(pgx.app, {
        get: (target, prop, receiver) =>
          prop === "transaction"
            ? () => Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" }))
            : (Reflect.get(target, prop, receiver) as unknown),
      }),
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
    });
    await busy(await call(failing, "POST", `/v1/actions/${p.action_id}/undo`, a.agentKey, {}, "u"));
  });
});

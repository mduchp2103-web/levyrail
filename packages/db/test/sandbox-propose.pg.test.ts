// REAL POSTGRES: the proposal of a sandbox key (ADR-014 §2.2 to §2.4) under role levyrail_app.
// Two tenants, each with its own site, a real USD budget, one agent with a real and a sandbox
// key.
import { createRegistry, customAdapter, httpRequestAdapter } from "@levyrail/actions-core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionError,
  type Db,
  type GenericProposalInput,
  actions,
  apiKeys,
  findOwnedAction,
  openWorkflow,
  prepareProposal,
  proposeGenericAction,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
const SB_LIMIT = 50n;
type K = "A" | "B";
type Kind = "real" | "sandbox";

describePg("a sandbox key's proposal (ADR-014, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant & { sandboxKey: string }>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Sp${k}`, 1_000_000n);
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_sp00000${k.toLowerCase()}`,
          secretHash: hex(`sp:${k}`),
          scopes: ["actions:write"],
          agentId: t.agent,
          sandbox: true,
        })
        .returning({ id: apiKeys.id });
      ten[k] = { ...t, sandboxKey: row?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const propose = (
    k: K,
    kind: Kind,
    idem: string,
    o: Partial<GenericProposalInput> & { amount?: string } = {},
  ) => {
    const { amount, ...rest } = o;
    return withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        {
          orgId: ten[k].org,
          agentId: ten[k].agent,
          ...(kind === "sandbox" ? { sandbox: true } : {}),
        },
        {
          idempotencyKey: idem,
          type: "http.request",
          payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "o" },
          estimate: { amount_micros: amount ?? "10", currency: "USD" },
          expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(Date.now() + 24 * HOUR),
          registry: createRegistry([httpRequestAdapter, customAdapter]),
          refuseUnderKillSwitch: true,
          apiKeyId: kind === "sandbox" ? ten[k].sandboxKey : ten[k].keys[0],
          ...(kind === "sandbox" ? { sandboxBudgetLimitMicros: SB_LIMIT } : {}),
          ...rest,
        },
        new Date(),
      ),
    );
  };
  /** Reserved micro-units on the org's real and sandbox USD budgets, and the sandbox limit. */
  const budgetsOf = async (k: K) => {
    const rows = await queryRows<{ sandbox: boolean; reserved: string; l: string }>(
      pgx.admin,
      sql`select b.sandbox, b.limit_micros::text as l,
                 coalesce((select sum(r.amount_micros) from cost_reservations r
                            where r.budget_id = b.id), 0)::text as reserved
            from budgets b where b.org_id = ${ten[k].org} and b.currency = 'USD'`,
    );
    const of = (s: boolean) => rows.find((r) => r.sandbox === s);
    return { real: of(false)?.reserved, sandbox: of(true)?.reserved, limit: of(true)?.l };
  };
  const countActions = async () =>
    (await queryRows<{ n: string }>(pgx.admin, sql`select count(*)::text as n from actions`))[0]?.n;
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof ActionError ? e.code : `other: ${String(e)}`;
    }
    return "no error";
  };

  it("a sandbox proposal is a sandbox action held on the sandbox budget, made on first use with the server's limit", async () => {
    for (const k of ["A", "B"] as const) {
      expect(await budgetsOf(k)).toEqual({ real: "0", sandbox: undefined, limit: undefined });
      const s = await propose(k, "sandbox", "one");
      expect(s.created).toBe(true);
      const [row] = await pgx.admin.select().from(actions).where(eq(actions.id, s.actionId));
      expect([row?.sandbox, row?.apiKeyId, row?.orgId]).toEqual([
        true,
        ten[k].sandboxKey,
        ten[k].org,
      ]);
      expect(await budgetsOf(k)).toEqual({ real: "0", sandbox: "10", limit: SB_LIMIT.toString() });
      // A `custom.*` type too, and the real key still holds on the real budget.
      const c = await propose(k, "sandbox", "custom", { type: "custom.probe", payload: { a: 1 } });
      expect(c.created).toBe(true);
      const r = await propose(k, "real", "real-one", { amount: "7" });
      const [real] = await pgx.admin.select().from(actions).where(eq(actions.id, r.actionId));
      expect(real?.sandbox).toBe(false);
      expect(await budgetsOf(k)).toEqual({ real: "7", sandbox: "20", limit: SB_LIMIT.toString() });
    }
    // The other tenant's budgets were made by its own proposals only: one sandbox row each.
    const n = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from budgets where sandbox`,
    );
    expect(n[0]?.n).toBe("2");
  });

  it("one Idempotency-Key under the real and the sandbox key gives two actions; each key replays its own", async () => {
    for (const k of ["A", "B"] as const) {
      const s = await propose(k, "sandbox", "same");
      const r = await propose(k, "real", "same");
      expect([s.created, r.created]).toEqual([true, true]);
      expect(r.actionId).not.toBe(s.actionId);
      expect(await propose(k, "sandbox", "same")).toEqual({ ...s, created: false });
      expect(await propose(k, "real", "same")).toEqual({ ...r, created: false });
      // Another input under the key is a conflict within the kind only.
      expect(await code(propose(k, "sandbox", "same", { amount: "11" }))).toBe(
        "idempotency_conflict",
      );
      // A key only the real side used is new for the sandbox key, whatever its input.
      await propose(k, "real", "real-only", { amount: "3" });
      const fresh = await propose(k, "sandbox", "real-only", { amount: "4" });
      expect(fresh.created).toBe(true);
    }
  });

  it("every other type is sandbox_type_unsupported for a sandbox key and writes nothing", async () => {
    for (const k of ["A", "B"] as const) {
      const before = [await countActions(), await budgetsOf(k)];
      for (const type of [
        "cms.publish_post",
        "x402.payment",
        "stripe.refund.create",
        "customx.y",
        "custom",
        "nope.unknown",
      ])
        expect(await code(propose(k, "sandbox", `t:${type}`, { type }))).toBe(
          "sandbox_type_unsupported",
        );
      // The managed proposal: refused before its replay lookup, which reads real actions.
      expect(
        await code(
          withOrg(app, ten[k].org, (tx) =>
            prepareProposal(
              tx,
              { orgId: ten[k].org, agentId: ten[k].agent, sandbox: true },
              {
                idempotencyKey: "same",
                workflowId: "00000000-0000-4000-8000-000000000000",
                title: "t",
                content: "c",
                expiresAt: new Date(Date.now() + HOUR),
              },
              new Date(),
            ),
          ),
        ),
      ).toBe("sandbox_type_unsupported");
      expect([await countActions(), await budgetsOf(k)]).toEqual(before);
      // A real key is told what it was told before.
      expect(await code(propose(k, "real", "t:unknown", { type: "nope.unknown" }))).toBe(
        "unknown_action_type",
      );
    }
  });

  it("a used-up sandbox budget refuses the sandbox proposal like a real one, and the real budget goes on", async () => {
    for (const k of ["A", "B"] as const) {
      const before = await budgetsOf(k);
      expect(await code(propose(k, "sandbox", "too-much", { amount: "1000" }))).toBe(
        "budget_exceeded",
      );
      expect(await budgetsOf(k)).toEqual(before);
      expect((await propose(k, "real", "after", { amount: "1000" })).created).toBe(true);
      // The limit is the one of the first use: a later call with another does not move it.
      await propose(k, "sandbox", "later", { amount: "1", sandboxBudgetLimitMicros: 9_999n });
      expect((await budgetsOf(k)).limit).toBe(SB_LIMIT.toString());
    }
  });

  it("findOwnedAction: an agent key sees only the actions of its own kind; a person sees both; never across tenants", async () => {
    for (const k of ["A", "B"] as const) {
      const other = k === "A" ? "B" : "A";
      const real = (await propose(k, "real", "own-real")).actionId;
      const sand = (await propose(k, "sandbox", "own-sand", { amount: "1" })).actionId;
      const see = (
        on: K,
        p: { agentId?: string; userId?: string; sandbox?: boolean },
        id: string,
      ) =>
        withOrg(
          app,
          ten[on].org,
          async (tx) => (await findOwnedAction(tx, { orgId: ten[on].org, ...p }, id))?.id,
        );
      const agent = ten[k].agent;
      // Real key: absent and `false` both mean real.
      expect(await see(k, { agentId: agent }, real)).toBe(real);
      expect(await see(k, { agentId: agent, sandbox: false }, real)).toBe(real);
      expect(await see(k, { agentId: agent }, sand)).toBeUndefined();
      expect(await see(k, { agentId: agent, sandbox: false }, sand)).toBeUndefined();
      // Sandbox key.
      expect(await see(k, { agentId: agent, sandbox: true }, sand)).toBe(sand);
      expect(await see(k, { agentId: agent, sandbox: true }, real)).toBeUndefined();
      // A person of the org sees both kinds.
      expect(await see(k, { userId: ten[k].user }, real)).toBe(real);
      expect(await see(k, { userId: ten[k].user }, sand)).toBe(sand);
      // The other tenant sees neither, with either kind of key or as a person.
      for (const id of [real, sand]) {
        expect(await see(other, { agentId: ten[other].agent }, id)).toBeUndefined();
        expect(await see(other, { agentId: ten[other].agent, sandbox: true }, id)).toBeUndefined();
        expect(await see(other, { userId: ten[other].user }, id)).toBeUndefined();
      }
    }
  });

  it("a sandbox key opens no workflow: refused before the replay of a real one, no draft taken", async () => {
    const T = new Date();
    for (const k of ["A", "B"] as const) {
      const open = (sandbox: boolean, idem: string) =>
        withOrg(app, ten[k].org, (tx) =>
          openWorkflow(
            tx,
            { orgId: ten[k].org, agentId: ten[k].agent, ...(sandbox ? { sandbox: true } : {}) },
            { idempotencyKey: idem, siteId: ten[k].site },
            T,
          ),
        );
      const counts = async () =>
        (
          await queryRows<{ w: string; d: string }>(
            pgx.admin,
            sql`select (select count(*) from workflows)::text as w,
                       (select count(*) from cms_drafts where assigned_workflow_id is not null)::text as d`,
          )
        )[0];
      const real = await open(false, "wf");
      expect(real.created).toBe(true);
      const before = await counts();
      // The key of the real workflow (a replay for a real key) and a new one: both refused.
      expect(await code(open(true, "wf"))).toBe("sandbox_type_unsupported");
      expect(await code(open(true, "wf-new"))).toBe("sandbox_type_unsupported");
      expect(await counts()).toEqual(before);
      expect(await open(false, "wf")).toEqual({ ...real, created: false });
    }
  });

  it("a sandbox proposal without the server's limit is a programming error and writes nothing", async () => {
    const before = await countActions();
    for (const bad of [undefined, 0n, -1n]) {
      const p = withOrg(app, ten.A.org, (tx) =>
        proposeGenericAction(
          tx,
          { orgId: ten.A.org, agentId: ten.A.agent, sandbox: true },
          {
            idempotencyKey: "no-limit",
            type: "http.request",
            payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "o" },
            estimate: { amount_micros: "1", currency: "USD" },
            expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR),
            maxExpiresAt: new Date(Date.now() + 24 * HOUR),
            registry: createRegistry([httpRequestAdapter]),
            refuseUnderKillSwitch: true,
            apiKeyId: ten.A.sandboxKey,
            ...(bad === undefined ? {} : { sandboxBudgetLimitMicros: bad }),
          },
          new Date(),
        ),
      );
      await expect(p).rejects.toThrow(RangeError);
    }
    expect(await countActions()).toBe(before);
  });
});

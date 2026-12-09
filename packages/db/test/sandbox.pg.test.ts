// REAL POSTGRES: migration 0090 (ADR-014 §2.1, §2.2) under role levyrail_app. Two tenants A and
// B, each with its own site, one agent with a real and a sandbox key, a user and a real USD
// budget. The token and report isolation is 0091's.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  apiKeys,
  budgets,
  costReservations,
  modelOperations,
  proposeGenericAction,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, action, hex, tenant, workflow } from "./action-fixtures.js";
import { delegatedTenant } from "./delegated-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
const LIMIT = 2_000_000n;
const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
type K = "A" | "B";
type Kind = "real" | "sandbox";

describePg("the sandbox key, action and budget (0090, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; wf: string; keys: Record<Kind, string> }>;
  let n = 0;

  const key = async (org: string, name: string, v: Record<string, unknown>) => {
    const [row] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: org,
        prefix: `lr_test_sb0000${name}`,
        secretHash: hex(name),
        scopes: ["actions:write"],
        ...v,
      })
      .returning({ id: apiKeys.id });
    return row?.id ?? "";
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      const low = k.toLowerCase();
      ten[k] = {
        ...t,
        wf: (await withOrg(app, org, (tx) => workflow(tx, t, "w0"))).id,
        budget: b?.id ?? "",
        keys: {
          real: await key(org, `${low}r`, { agentId: t.agent }),
          sandbox: await key(org, `${low}s`, { agentId: t.agent, sandbox: true }),
        },
      };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const values = (k: K, o: { key?: string | null; sandbox?: boolean; idem?: string }) => {
    const name = o.idem ?? `a${String(++n)}`;
    return {
      orgId: ten[k].org,
      type: "http.request",
      agentId: ten[k].agent,
      apiKeyId: o.key === undefined ? ten[k].keys.real : o.key,
      ...(o.sandbox === undefined ? {} : { sandbox: o.sandbox }),
      idempotencyKey: name,
      fingerprint: hex(name),
      targetKind: "generic",
      executionMode: "delegated",
      snapshotSchema: "levyrail.action.v1",
      snapshotHash: hex(`snap:${name}:${String(++n)}`),
      expiresAt: new Date(T0.getTime() + HOUR),
    };
  };
  const act = (k: K, kind: Kind, idem?: string) =>
    withOrg(app, ten[k].org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values(
          values(k, {
            key: ten[k].keys[kind],
            sandbox: kind === "sandbox",
            ...(idem === undefined ? {} : { idem }),
          }),
        )
        .returning();
      if (a === undefined) throw new Error("no action");
      return a;
    });
  const sandboxBudget = (k: K, limit = LIMIT, currency = "USD") =>
    withOrg(app, ten[k].org, async (tx) => {
      const rows = await queryRows<{ id: string }>(
        tx,
        sql`select ensure_sandbox_budget(${currency}, ${limit}::numeric) as id`,
      );
      return rows[0]?.id ?? "";
    });
  /** The hold of `action` (or of a model call when null) on `budget`, as the app. */
  const hold = (k: K, action: string | null, budget: string, amount = 1_000n) =>
    withOrg(app, ten[k].org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values(
          action === null
            ? {
                orgId: ten[k].org,
                workflowId: ten[k].wf,
                provider: "anthropic",
                model: "claude-haiku-5-5",
                priceVersionId: PRICE,
                maxInputTokens: 1_000_000,
                maxOutputTokens: 4_000,
                costCapMicros: 510_000n, // ADR-004a §6: the documented ceiling
              }
            : {
                orgId: ten[k].org,
                kind: "action",
                actionId: action,
                currency: "USD",
                costCapMicros: amount,
              },
        )
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: budget,
        operationId: op?.id ?? "",
        amountMicros: action === null ? 510_000n : amount,
        expiresAt: new Date(Date.now() + HOUR),
      });
    });
  const reservedOn = async (budget: string) =>
    (
      await admin<{ n: string }>(
        sql`select count(*)::text as n from cost_reservations where budget_id = ${budget}`,
      )
    )[0]?.n;

  it("an action carries the flag of its key, and no other", async () => {
    for (const k of ["A", "B"] as const) {
      expect((await act(k, "real")).sandbox).toBe(false);
      expect((await act(k, "sandbox")).sandbox).toBe(true);
    }
    const refused = /sandbox is the flag of the proposing key/;
    const insert = (k: K, o: Parameters<typeof values>[1]) =>
      withOrg(app, ten[k].org, (tx) => tx.insert(actions).values(values(k, o)));
    // The default (false) under a sandbox key, true under a real key, true with no key.
    await expectDbError(insert("A", { key: ten.A.keys.sandbox }), refused);
    await expectDbError(insert("A", { key: ten.A.keys.real, sandbox: true }), refused);
    await expectDbError(insert("A", { key: null, sandbox: true }), refused);
    await insert("A", { key: null });
    // B's sandbox key does not make A's action a sandbox action: the key is not A's at all.
    await expectDbError(
      insert("A", { key: ten.B.keys.sandbox, sandbox: true }),
      /cross-tenant reference/,
    );
  });

  it("one idempotency key under the real and the sandbox key makes two actions, not three", async () => {
    const real = await act("A", "real", "same-key");
    const sandbox = await act("A", "sandbox", "same-key");
    expect(real.id).not.toBe(sandbox.id);
    await expectDbError(
      act("A", "sandbox", "same-key"),
      /actions_org_id_agent_id_idempotency_key_key/,
    );
    await expectDbError(
      act("A", "real", "same-key"),
      /actions_org_id_agent_id_idempotency_key_key/,
    );
    // The other tenant's same key is its own.
    await act("B", "sandbox", "same-key");
    // A managed replay on one post breaks two unique indexes; the key speaks first, as before
    // 0090 (the route reads "this post already has an open action" from the other one).
    const w = { id: ten.A.wf, postId: "100" };
    await withOrg(app, ten.A.org, (tx) => action(tx, ten.A, w, "managed"));
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => action(tx, ten.A, w, "managed")),
      /"actions_org_id_agent_id_idempotency_key_key"/,
    );
  });

  it("the flags never change: key, action, budget", async () => {
    const a = await act("A", "sandbox");
    const sb = await sandboxBudget("A");
    for (const [q, pattern] of [
      [sql`update actions set sandbox = false where id = ${a.id}`, /state changes only through/],
      [
        sql`update api_keys set sandbox = false where id = ${ten.A.keys.sandbox}`,
        /only allowed change is a revocation/,
      ],
      [sql`update budgets set sandbox = false where id = ${sb}`, /sandbox is fixed/],
      [sql`update budgets set sandbox = true where id = ${ten.A.budget}`, /sandbox is fixed/],
    ] as const)
      await expectDbError(pgx.admin.execute(q), pattern);
    // Not with a revocation either: the one update a key allows.
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.api_key_revoke', 'on', true)`);
        await tx.execute(
          sql`update api_keys set revoked_at = now(), sandbox = false where id = ${ten.A.keys.sandbox}`,
        );
      }),
      /only allowed change is a revocation/,
    );
    // The budget's other columns still change for the owner.
    await pgx.admin.execute(sql`update budgets set limit_micros = limit_micros where id = ${sb}`);
  });

  it("a human key and a key of no principal cannot be sandbox keys", async () => {
    await expectDbError(
      key(ten.A.org, "ah", { userId: ten.A.user, sandbox: true }),
      /api_keys_sandbox_agent/,
    );
    await expectDbError(key(ten.A.org, "an", { sandbox: true }), /api_keys_sandbox_agent/);
  });

  it("the sandbox budget is made once per org and currency, with the first limit", async () => {
    const [first, again, other] = [
      await sandboxBudget("A"),
      await sandboxBudget("A", 9_000_000n),
      await sandboxBudget("B", 3_000_000n),
    ];
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    const many = await Promise.all(Array.from({ length: 8 }, () => sandboxBudget("A", 7n, "EUR")));
    expect(new Set(many).size).toBe(1);
    const rows = await admin<{ org_id: string; currency: string; sandbox: boolean; l: string }>(
      sql`select org_id, currency, sandbox, limit_micros::text as l from budgets
           where org_id in (${ten.A.org}, ${ten.B.org}) order by org_id, currency, sandbox`,
    );
    const of = (k: K) =>
      rows.filter((r) => r.org_id === ten[k].org).map((r) => [r.currency, r.sandbox, r.l]);
    expect(of("A")).toEqual([
      ["EUR", true, "7"],
      ["USD", false, "100000000"],
      ["USD", true, String(LIMIT)],
    ]);
    expect(of("B")).toEqual([
      ["USD", false, "100000000"],
      ["USD", true, "3000000"],
    ]);
    // Each tenant reads only its own, through the app role.
    const seen = await withOrg(app, ten.A.org, (tx) => tx.select().from(budgets));
    expect(new Set(seen.map((b) => b.orgId))).toEqual(new Set([ten.A.org]));
    for (const q of [
      sql`select ensure_sandbox_budget('USD', 0)`,
      sql`select ensure_sandbox_budget('USD', -1)`,
      sql`select ensure_sandbox_budget(null, 5)`,
      sql`select ensure_sandbox_budget('USD', null)`,
    ])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(q)),
        /a currency and a limit above zero/,
      );
    await expectDbError(
      app.execute(sql`select ensure_sandbox_budget('USD', 5)`),
      /no org in the session/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx
          .insert(budgets)
          .values({ orgId: ten.A.org, currency: "GBP", limitMicros: 5n, sandbox: true }),
      ),
      /permission denied/,
    );
  });

  it("a sandbox action holds on the sandbox budget only, a real one on the real budget only", async () => {
    for (const k of ["A", "B"] as const) {
      const sb = await sandboxBudget(k);
      const before = [await reservedOn(ten[k].budget), await reservedOn(sb)];
      const refused = /a sandbox budget holds sandbox actions only/;
      const s = await act(k, "sandbox");
      const r = await act(k, "real");
      await expectDbError(hold(k, s.id, ten[k].budget), refused);
      await expectDbError(hold(k, r.id, sb), refused);
      // A model call (no action) is real.
      await expectDbError(hold(k, null, sb), refused);
      expect([await reservedOn(ten[k].budget), await reservedOn(sb)]).toEqual(before);
      await hold(k, s.id, sb);
      await hold(k, r.id, ten[k].budget);
      await hold(k, null, ten[k].budget);
      expect([await reservedOn(ten[k].budget), await reservedOn(sb)]).toEqual([
        String(Number(before[0]) + 2),
        String(Number(before[1]) + 1),
      ]);
    }
    // A's sandbox action on B's sandbox budget: the tenant check comes first.
    const s = await act("A", "sandbox");
    await expectDbError(hold("A", s.id, await sandboxBudget("B")), /cross-tenant reference/);
  });

  it("a used-up sandbox budget refuses the next sandbox hold and leaves the real budget alone", async () => {
    const sb = await sandboxBudget("B");
    const limit = 3_000_000n; // B's, from the test above or this call
    const [{ l } = { l: "" }] = await admin<{ l: string }>(
      sql`select limit_micros::text as l from budgets where id = ${sb}`,
    );
    const a = await act("B", "sandbox");
    await expectDbError(hold("B", a.id, sb, BigInt(l) + limit), /budget_exceeded/);
    const r = await act("B", "real");
    await hold("B", r.id, ten.B.budget, 5_000n);
  });

  it("a real key's proposal holds on the real budget when the org also has a sandbox budget", async () => {
    for (const name of ["SbP", "SbQ"]) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      const sb = await withOrg(app, t.org, async (tx) => {
        const rows = await queryRows<{ id: string }>(
          tx,
          sql`select ensure_sandbox_budget('USD', 500::numeric) as id`,
        );
        return rows[0]?.id ?? "";
      });
      for (let i = 0; i < 3; i++)
        await withOrg(app, t.org, (tx) =>
          proposeGenericAction(
            tx,
            { orgId: t.org, agentId: t.agent },
            {
              idempotencyKey: `p${String(i)}`,
              type: "http.request",
              payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "o" },
              estimate: { amount_micros: "10", currency: "USD" },
              expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR),
              maxExpiresAt: new Date(Date.now() + 24 * HOUR),
              registry: createRegistry([httpRequestAdapter]),
              refuseUnderKillSwitch: true,
              apiKeyId: t.keys[0],
            },
            new Date(),
          ),
        );
      expect([await reservedOn(t.budget), await reservedOn(sb)]).toEqual(["3", "0"]);
    }
  });
});

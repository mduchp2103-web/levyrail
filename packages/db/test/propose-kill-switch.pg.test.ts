// REAL POSTGRES: LEV-012 A6 (docs/api-spec-v1.md §4.6; ADR-008 §2.5 "Propose: refused at once ...
// with the scope only. Nothing is written"): proposeAction answers `KillSwitchActive` when a
// switch covers the proposing key's org, the key or the whole system. Tenants A and B, two keys
// in A, one in B, two sites in each.
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  KillSwitchActive,
  actions,
  apiKeys,
  openWorkflow,
  proposeAction,
  setKillSwitch,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const cms: CmsReader = {
  readPost: (): Promise<CmsPost> =>
    Promise.resolve({
      postId: "",
      status: "draft",
      version: "v1",
      title: "",
      content: "",
      link: "",
    }),
};
type K = "A" | "B";
type KeyName = "A1" | "A2" | "B1";
const SECRET_REASON = "maintenance window for the migration of acme";

describePg("a proposal under a kill switch (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const keys = {} as Record<KeyName, string>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 40, org));
    }
    for (const name of ["A1", "A2", "B1"] as const) {
      const t = ten[name.charAt(0) as K];
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_pk0000${name.toLowerCase()}`,
          secretHash: hex(name),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning({ id: apiKeys.id });
      keys[name] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const set = (k: K, state: "on" | "off", key: KeyName | null = null) =>
    setKillSwitch(app, ten[k].org, {
      userId: ten[k].user,
      scope: key === null ? "org" : "api_key",
      apiKeyId: key === null ? null : keys[key],
      state,
      reason: SECRET_REASON,
    });
  const global = (state: "on" | "off") =>
    pgx.admin.execute(sql`select set_global_kill_switch(${state}, 'ops:test', ${SECRET_REASON})`);
  const count = async () =>
    Number(
      (await queryRows<{ n: string }>(pgx.admin, sql`select count(*)::text as n from actions`))[0]
        ?.n,
    );
  /** A proposal by `key` of tenant `k`, with a new workflow and key unless given. */
  const propose = (
    k: K,
    key: KeyName,
    o: { idem?: string; expiresAt?: Date; workflow?: string; refuse?: boolean } = {},
  ) =>
    withOrg(app, ten[k].org, async (tx) => {
      const p = { orgId: ten[k].org, agentId: ten[k].agent };
      const idem = o.idem ?? `i-${String(++n)}`;
      const w =
        o.workflow ??
        (await openWorkflow(tx, p, { idempotencyKey: `w-${idem}`, siteId: ten[k].site }, T0))
          .workflowId;
      return proposeAction(
        tx,
        cms,
        p,
        {
          idempotencyKey: idem,
          workflowId: w,
          title: "t",
          content: idem,
          expiresAt: o.expiresAt ?? new Date(T0.getTime() + 3_600_000),
          apiKeyId: keys[key],
          refuseUnderKillSwitch: o.refuse ?? true,
        },
        T0,
      );
    });
  const scopeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof KillSwitchActive) return { scope: e.scope, message: e.message };
      throw e;
    }
    return undefined;
  };

  it("no switch: the proposal is made", async () => {
    expect((await propose("A", "A1")).created).toBe(true);
  });

  it("an org switch refuses every key of that org with the scope `org`, and nothing is written", async () => {
    await set("A", "on");
    const before = await count();
    for (const key of ["A1", "A2"] as const) {
      const refused = await scopeOf(propose("A", key));
      expect(refused?.scope).toBe("org");
      // The scope only, never the reason the person gave.
      expect(refused?.message.includes(SECRET_REASON)).toBe(false);
    }
    expect(await count()).toBe(before);
    // The other tenant is not covered.
    expect((await propose("B", "B1")).created).toBe(true);
    await set("A", "off");
    expect((await propose("A", "A1")).created).toBe(true);
  });

  it("a key switch refuses that key only, with the scope `api_key`", async () => {
    await set("A", "on", "A1");
    expect((await scopeOf(propose("A", "A1")))?.scope).toBe("api_key");
    expect((await propose("A", "A2")).created).toBe(true);
    expect((await propose("B", "B1")).created).toBe(true);
    await set("A", "off", "A1");
    expect((await propose("A", "A1")).created).toBe(true);
  });

  it("the global switch refuses every tenant with the scope `global`", async () => {
    await global("on");
    try {
      expect((await scopeOf(propose("A", "A1")))?.scope).toBe("global");
      expect((await scopeOf(propose("B", "B1")))?.scope).toBe("global");
      // The widest scope is the one named, whatever else is on.
      await set("A", "on");
      expect((await scopeOf(propose("A", "A2")))?.scope).toBe("global");
      await set("A", "off");
    } finally {
      await global("off");
    }
    expect((await propose("A", "A1")).created).toBe(true);
  });

  it("is refused before the input is looked at, and after a replay is answered", async () => {
    // A proposal made before the switch: its replay is the stored answer, not a refusal.
    const first = await propose("A", "A1", { idem: "stable" });
    const workflowOf = async () =>
      (await withOrg(app, ten.A.org, (tx) => tx.select().from(actions))).find(
        (a) => a.id === first.actionId,
      )?.workflowId ?? "";
    const w = await workflowOf();
    await set("A", "on");
    try {
      const again = await propose("A", "A1", { idem: "stable", workflow: w });
      expect(again).toMatchObject({ actionId: first.actionId, created: false });
      // A new key with an expiry in the past: the switch is what the caller is told.
      const past = await scopeOf(propose("A", "A1", { expiresAt: new Date(T0.getTime() - 1) }));
      expect(past?.scope).toBe("org");
    } finally {
      await set("A", "off");
    }
  });

  it("without the option a proposal under a switch is made (dispatch is what stops it)", async () => {
    await set("A", "on");
    try {
      expect((await propose("A", "A1", { refuse: false })).created).toBe(true);
    } finally {
      await set("A", "off");
    }
  });
});

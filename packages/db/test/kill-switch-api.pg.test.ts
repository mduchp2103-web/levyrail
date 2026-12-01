// REAL POSTGRES: the TypeScript layer of the kill switch (LEV-012 A6, docs/api-spec-v1.md §4.6;
// docs/lev-012/spec.md §5.1 "setter's wait is bounded"): setKillSwitch runs the setter in its
// own transaction with a lock_timeout and tells "busy" apart from every other failure;
// readKillSwitchStatus shows a tenant its own org and keys and whether the global switch is on,
// never a reason, an actor or another tenant's row. Tenants A and B, two keys in A, one in B.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionError,
  type Db,
  KillSwitchBusy,
  KillSwitchInvalid,
  apiKeys,
  readKillSwitchStatus,
  setKillSwitch,
  users,
  withOrg,
} from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

type K = "A" | "B";

describePg("kill switch TypeScript layer (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const keys = {} as Record<"A1" | "A2" | "B1", string>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 4, org));
    }
    for (const name of ["A1", "A2", "B1"] as const) {
      const t = ten[name.charAt(0) as K];
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_ka0000${name.toLowerCase()}`,
          secretHash: hex(name),
          scopes: ["actions:read"],
          agentId: t.agent,
        })
        .returning({ id: apiKeys.id });
      keys[name] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const set = (
    k: K,
    state: "on" | "off",
    key: keyof typeof keys | null = null,
    reason = "test",
    waitMs?: number,
  ) =>
    setKillSwitch(app, ten[k].org, {
      userId: ten[k].user,
      scope: key === null ? "org" : "api_key",
      apiKeyId: key === null ? null : keys[key],
      state,
      reason,
      ...(waitMs === undefined ? {} : { waitMs }),
    });
  const status = (k: K) => withOrg(app, ten[k].org, (tx) => readKillSwitchStatus(tx, ten[k].org));

  it("nothing was ever switched: everything off, no time, no row; 'off' changes nothing", async () => {
    expect(await status("A")).toEqual({
      org: { state: "off", since: null },
      apiKeys: [],
      global: { state: "off" },
    });
    expect(await set("A", "off")).toBeNull();
  });

  it("org on, then the same again: one row, the second call changes nothing and shows the stored one", async () => {
    const first = await set("A", "on", null, "incident 1");
    expect(first).toMatchObject({
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "incident 1",
    });
    const again = await set("A", "on", null, "a different reason");
    expect(again).toEqual(first); // the stored row, not the new reason
    const s = await status("A");
    expect(s.org).toEqual({ state: "on", since: first?.occurredAt });
    expect(await status("B")).toMatchObject({ org: { state: "off", since: null }, apiKeys: [] });
    await set("A", "off");
    expect((await status("A")).org.state).toBe("off");
    expect((await status("A")).org.since).not.toBeNull(); // the "off" row exists now
  });

  it("a key switch lists that key only, in A; B's key is another tenant's: the generic not_found", async () => {
    await set("A", "on", "A1", "key leaked");
    const s = await status("A");
    expect(s.apiKeys.map((k) => [k.apiKeyId, k.state])).toEqual([[keys.A1, "on"]]);
    expect(s.apiKeys[0]?.since).toBeInstanceOf(Date);
    expect((await status("B")).apiKeys).toEqual([]);
    const own = setKillSwitch(app, ten.A.org, {
      userId: ten.A.user,
      scope: "api_key",
      apiKeyId: keys.B1,
      state: "on",
      reason: "x",
    });
    const unknown = setKillSwitch(app, ten.A.org, {
      userId: ten.A.user,
      scope: "api_key",
      apiKeyId: "01900000-0000-7000-8000-000000000000",
      state: "on",
      reason: "x",
    });
    await expect(own).rejects.toMatchObject({ name: "ActionError", code: "not_found" });
    await expect(unknown).rejects.toMatchObject({ name: "ActionError", code: "not_found" });
    expect((await status("B")).apiKeys).toEqual([]);
    await set("A", "off", "A1");
  });

  it("a user of another org cannot set A's switch; a reason with a key in it is refused", async () => {
    await expect(
      setKillSwitch(app, ten.A.org, {
        userId: ten.B.user,
        scope: "org",
        apiKeyId: null,
        state: "on",
        reason: "x",
      }),
    ).rejects.toBeInstanceOf(ActionError);
    await expect(
      set("A", "on", null, "paste lr_live_abcd1234_" + "x".repeat(30)),
    ).rejects.toBeInstanceOf(KillSwitchInvalid);
    expect((await status("A")).org.state).toBe("off");
  });

  it("a global switch shows as global on, with nothing else, to every tenant", async () => {
    await pgx.admin.execute(sql`select set_global_kill_switch('on', 'ops:test', 'maintenance')`);
    try {
      for (const k of ["A", "B"] as const)
        expect((await status(k)).global).toEqual({ state: "on" });
    } finally {
      await pgx.admin.execute(sql`select set_global_kill_switch('off', 'ops:test', 'done')`);
    }
    expect((await status("A")).global).toEqual({ state: "off" });
  });

  it("a setter that cannot take its lock in time is KillSwitchBusy and has switched nothing", async () => {
    await set("A", "on");
    await set("A", "off"); // the gate and hold rows of org A exist
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const holder = pgx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from kill_switch_gates where scope_key = ${"org:" + ten.A.org} for update`,
      );
      started();
      await gate;
    });
    holder.catch(() => undefined);
    await ready;
    try {
      const began = Date.now();
      await expect(set("A", "on", null, "busy", 300)).rejects.toBeInstanceOf(KillSwitchBusy);
      expect(Date.now() - began).toBeLessThan(5_000);
    } finally {
      release();
      await holder;
    }
    expect((await status("A")).org.state).toBe("off"); // nothing was written
    expect((await set("A", "on", null, "now it works"))?.reason).toBe("now it works");
    await set("A", "off");
  });

  it("an agency sees its own switch, never its client's: the status of an org is that org's rows only", async () => {
    // RLS lets a platform see its sellers' rows, so the org filter of the query is what counts.
    const agency = await createOrg(pgx.admin, "Agency", "platform");
    const client = await createOrg(pgx.admin, "Client", "seller", agency);
    const [clientUser] = await pgx.admin
      .insert(users)
      .values({ orgId: client, displayName: "client user" })
      .returning({ id: users.id });
    await setKillSwitch(app, client, {
      userId: clientUser?.id ?? "",
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "the client's own",
    });
    const own = await withOrg(app, agency, (tx) => readKillSwitchStatus(tx, agency));
    expect(own.org).toEqual({ state: "off", since: null });
    const clients = await withOrg(app, client, (tx) => readKillSwitchStatus(tx, client));
    expect(clients.org.state).toBe("on");
  });

  it("a wait that is not a number is a RangeError, not a refused reason; a huge one is clamped", async () => {
    await expect(set("A", "off", null, "x", Number.NaN)).rejects.toBeInstanceOf(RangeError);
    await expect(set("A", "off", null, "x", Number.POSITIVE_INFINITY)).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(set("A", "off", null, "x", 1e12)).resolves.not.toThrow();
  });

  it("the wait is a limit on the whole setter, not on each lock: two waits of 400 and 850 ms under waitMs 500", async () => {
    await set("A", "on");
    await set("A", "off"); // the gate and hold rows of org A exist
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const hold = async (statement: ReturnType<typeof sql>, ms: number) => {
      let started!: () => void;
      const ready = new Promise<void>((r) => (started = r));
      const done = pgx.admin.transaction(async (tx) => {
        await tx.execute(statement);
        started();
        await sleep(ms);
      });
      done.catch(() => undefined);
      await ready;
      return { done };
    };
    // The gate is held 400 ms, the hold row shared 850 ms: the setter gets the gate at 400 ms
    // and then waits for the hold row until 850 ms. Each wait is under 500 ms, the sum is not.
    const holdShared = await hold(
      sql`select 1 from kill_switch_locks where scope_key = ${"org:" + ten.A.org} for share`,
      850,
    );
    const holdGate = await hold(
      sql`select 1 from kill_switch_gates where scope_key = ${"org:" + ten.A.org} for update`,
      400,
    );
    const began = Date.now();
    await expect(set("A", "on", null, "slow", 500)).rejects.toBeInstanceOf(KillSwitchBusy);
    expect(Date.now() - began).toBeLessThan(800);
    await Promise.all([holdShared.done, holdGate.done]);
    expect((await status("A")).org.state).toBe("off"); // nothing was written
  });
});

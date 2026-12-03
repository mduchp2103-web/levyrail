// REAL POSTGRES: migration 0042 (ADR-005 §2.4, issue #191 point 9; docs/lev-012/spec.md §5.3).
// Two tenants without a parent (A, B), and an account X with two workspaces (W1, W2); every
// tenant has its own sites. The lock is the org kill switch written by the operator.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, apiKeys, readKillSwitchStatus, withOrg } from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type Row = Record<
  | "id"
  | "scope"
  | "org_id"
  | "api_key_id"
  | "state"
  | "actor_kind"
  | "actor_user_id"
  | "actor_label"
  | "reason",
  string | null
>;
type K = "A" | "B" | "W1" | "W2";
const LABEL = "ops:on-call";
const SECRET_REASON = "abuse report 4711, internal note";

describePg("account lock (0042, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let account: string;
  const ten = {} as Record<K, Tenant>;
  const keys = {} as Record<K, string>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    account = await createOrg(pgx.admin, "X", "platform");
    for (const k of ["A", "B", "W1", "W2"] as const) {
      const org = k.startsWith("W")
        ? await createOrg(pgx.admin, k, "seller", account)
        : await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: org,
          prefix: `lr_test_lock00${k.toLowerCase().padEnd(2, "0")}`,
          secretHash: hex(k),
          scopes: ["actions:write"],
          agentId: ten[k].agent,
        })
        .returning({ id: apiKeys.id });
      keys[k] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = (): Db => pgx.admin;
  const lock = (org: string, label: string | null = LABEL, reason: string | null = SECRET_REASON) =>
    queryRows<Row>(admin(), sql`select * from lock_account(${org}::uuid, ${label}, ${reason})`);
  const unlock = (org: string, reason = "cleared") =>
    queryRows<Row>(admin(), sql`select * from unlock_account(${org}::uuid, ${LABEL}, ${reason})`);
  const locked = async (org: string) =>
    (await queryRows<{ l: boolean }>(admin(), sql`select org_locked(${org}::uuid) as l`))[0]?.l;
  const set = (k: K, state: string, key: string | null = null) =>
    withOrg(app, ten[k].org, (tx) =>
      queryRows<Row>(
        tx,
        sql`select * from set_kill_switch(${key === null ? "org" : "api_key"}, ${key}::uuid, ${state},
              ${ten[k].user}::uuid, 'customer reason')`,
      ),
    );
  const covers = async (k: K) =>
    (
      await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ s: string | null }>(
          tx,
          sql`select kill_switch_covers(${ten[k].org}::uuid, null) as s`,
        ),
      )
    )[0]?.s ?? null;
  const count = async (where: SQL) =>
    (await queryRows<{ n: number }>(admin(), sql`select count(*)::int as n from ${where}`))[0]?.n;
  const switchRows = (org: string) => count(sql`kill_switches where org_id = ${org}`);
  const events = (org: string, kind: string) =>
    count(sql`auth_events where org_id = ${org} and kind = ${kind}`);
  /** Everything a tenant session can get about its own switches, as one text. */
  const tenantView = (k: K) =>
    withOrg(app, ten[k].org, async (tx) =>
      JSON.stringify([
        await queryRows(
          tx,
          sql`select id, scope, org_id, api_key_id, state, actor_kind, actor_user_id, actor_label,
                     reason, occurred_at from kill_switches`,
        ),
        await queryRows(tx, sql`select * from kill_switch_state(${ten[k].org}::uuid)`),
        await readKillSwitchStatus(tx, ten[k].org),
      ]),
    );

  it("shape: an org row may be the operator's; an api_key row may not", async () => {
    const ins = (scope: string, key: string | null) =>
      admin().execute(
        sql`insert into kill_switches (id, scope, org_id, api_key_id, state, actor_kind, actor_label, reason)
            values (gen_random_uuid(), ${scope}, ${ten.B.org}::uuid, ${key}::uuid, 'off', 'operator', 'ops', 'r')`,
      );
    await expectDbError(ins("api_key", keys.B), /kill_switches_scope_shape/);
    await ins("org", null);
    expect(await switchRows(ten.B.org)).toBe(1);
    expect(await locked(ten.B.org)).toBe(false); // an operator's "off" is not a lock
  });

  it("privileges: no runtime role executes lock_account, unlock_account, set_account_lock or org_locked", async () => {
    for (const role of ["levyrail_app", "levyrail_auth"])
      for (const call of [
        sql`select * from lock_account(${account}::uuid, 'ops', 'r')`,
        sql`select * from unlock_account(${account}::uuid, 'ops', 'r')`,
        sql`select * from set_account_lock(${account}::uuid, 'on', 'ops', 'r')`,
        sql`select org_locked(${account}::uuid)`,
      ])
        await expectDbError(
          admin().transaction(async (tx) => {
            await tx.execute(sql.raw(`set local role ${role}`));
            await tx.execute(call);
          }),
          /permission denied for function/,
        );
    expect(await switchRows(account)).toBe(0);
  });

  it("arguments: an unknown org, a blank reason or label, a secret-shaped reason and REPEATABLE READ are refused; nothing is written", async () => {
    await expectDbError(lock("00000000-0000-4000-8000-000000000000"), /organization not found/);
    await expectDbError(lock(account, LABEL, " \n"), /reason/);
    await expectDbError(lock(account, null), /label/);
    await expectDbError(lock(account, LABEL, "k".repeat(40)), /reason/);
    await expectDbError(
      admin().transaction(
        (tx) => tx.execute(sql`select * from lock_account(${account}::uuid, 'ops', 'r')`),
        { isolationLevel: "repeatable read" },
      ),
      /READ COMMITTED/,
    );
    for (const k of ["W1", "W2"] as const) expect(await switchRows(ten[k].org)).toBe(0);
  });

  it("lock: the account and both its workspaces are locked, also over a customer's own switch; no other tenant is", async () => {
    await set("W1", "on"); // the customer's own switch: on, but not a lock
    expect(await locked(ten.W1.org)).toBe(false);
    await set("A", "on");

    const written = await lock(account);
    expect(written.map((r) => r.org_id).sort()).toEqual([account, ten.W1.org, ten.W2.org].sort());
    for (const r of written)
      expect([r.scope, r.state, r.actor_kind, r.actor_user_id, r.actor_label, r.reason]).toEqual([
        "org",
        "on",
        "operator",
        null,
        LABEL,
        SECRET_REASON,
      ]);
    for (const org of [account, ten.W1.org, ten.W2.org]) {
      expect(await locked(org)).toBe(true);
      expect(await events(org, "account_locked")).toBe(1);
    }
    expect(await switchRows(ten.W1.org)).toBe(2); // the customer's row and the operator's
    // The other tenants: A has its own switch on and is not locked; B is untouched.
    expect(await locked(ten.A.org)).toBe(false);
    expect(await locked(ten.B.org)).toBe(false);
    expect(await events(ten.A.org, "account_locked")).toBe(0);
    expect(await covers("W2")).toBe("org"); // what stops dispatch and proposals (§5.2 case 5)
    expect(await covers("B")).toBeNull();

    // A second lock writes nothing; its reason and label are held to the same rule all the same.
    expect(await lock(account, LABEL, "again")).toEqual([]);
    await expectDbError(lock(account, LABEL, " "), /reason/);
    await expectDbError(lock(account, null, "again"), /label/);
    expect(await switchRows(ten.W2.org)).toBe(1);
    expect(await events(ten.W2.org, "account_locked")).toBe(1);
  });

  it("a user of a locked org cannot change its org switch, on or off; another tenant's user can", async () => {
    for (const state of ["off", "on"])
      for (const k of ["W1", "W2"] as const) {
        const err = await set(k, state).then(
          () => null,
          (e: unknown) => e,
        );
        let code: unknown;
        for (let x: unknown = err; x instanceof Error; x = x.cause)
          code ??= (x as { code?: unknown }).code;
        expect(code).toBe("LRW02");
      }
    expect(await switchRows(ten.W1.org)).toBe(2);
    expect(await switchRows(ten.W2.org)).toBe(1);
    expect(await locked(ten.W1.org)).toBe(true);
    // A key switch of the locked org is not the lock's business (authentication is, 0043).
    expect((await set("W2", "on", keys.W2))[0]?.state).toBe("on");
    // Tenant A turns its own switch off as before.
    expect((await set("A", "off"))[0]?.state).toBe("off");
  });

  it("a tenant never reads the operator's rows, reason or label: not from the table, the state function or the setter", async () => {
    for (const k of ["W1", "W2", "A", "B"] as const) {
      const view = await tenantView(k);
      for (const secret of [SECRET_REASON, LABEL, "operator", "ops"])
        expect(view).not.toContain(secret);
    }
    // The state itself is told: on, since the lock.
    const status = await withOrg(app, ten.W2.org, (tx) => readKillSwitchStatus(tx, ten.W2.org));
    expect(status.org.state).toBe("on");
    expect(status.org.since).toBeInstanceOf(Date);
    expect(status.apiKeys.map((s) => [s.apiKeyId, s.state])).toEqual([[keys.W2, "on"]]);
    // The owner still sees the full row (the audit trail is intact).
    expect(
      await count(sql`kill_switches where org_id = ${ten.W2.org} and reason = ${SECRET_REASON}`),
    ).toBe(1);
    // Another org's state is refused, also for a workspace of the same account.
    for (const other of [ten.B.org, ten.W1.org, account])
      await expectDbError(
        withOrg(app, ten.W2.org, (tx) =>
          tx.execute(sql`select * from kill_switch_state(${other}::uuid)`),
        ),
        /not visible/,
      );
  });

  // CI of #627: rls-smoke's sweep (infra) opens a permissive policy on purpose and must still see
  // the operator's GLOBAL row; the restrictive policy may hide the operator's org rows only.
  it("the restrictive policy leaves global rows to the permissive one: an open policy shows the global row, never an operator's org row", async () => {
    await admin().execute(
      sql`select * from set_global_kill_switch('off', 'ops:global', 'global note')`,
    );
    await admin().execute(
      sql`select * from set_global_kill_switch('on', 'ops:global', 'global note')`,
    );
    try {
      const seen = (role: "open" | "normal") =>
        admin()
          .transaction(async (tx) => {
            if (role === "open")
              await tx.execute(
                sql`create policy zz_open on kill_switches for select to levyrail_app using (true)`,
              );
            await tx.execute(sql`set local role levyrail_app`);
            await tx.execute(sql`select set_config('app.org_id', ${ten.A.org}, true)`);
            const rows = await queryRows<{
              scope: string;
              actor_kind: string;
              org_id: string | null;
            }>(tx, sql`select scope, actor_kind, org_id from kill_switches`);
            throw Object.assign(new Error("rollback"), { rows });
          })
          .catch((e: unknown) => {
            const rows = (
              e as { rows?: { scope: string; actor_kind: string; org_id: string | null }[] }
            ).rows;
            if (rows === undefined) throw e;
            return rows;
          });
      // Precondition (C4, N4): operator org rows exist, or "none is shown" below proves nothing.
      expect(
        await count(sql`kill_switches where scope = 'org' and actor_kind = 'operator'`),
      ).toBeGreaterThan(0);
      // As migrated: tenant A sees no global row and no operator row at all.
      const normal = await seen("normal");
      expect(normal.filter((r) => r.scope === "global" || r.actor_kind === "operator")).toEqual([]);
      // With a permissive policy opened by mistake: the global row shows (the fault is visible
      // to the sweep), and the operator's org rows of other tenants still do not.
      const open = await seen("open");
      expect(open.some((r) => r.scope === "global")).toBe(true);
      expect(open.filter((r) => r.scope !== "global" && r.actor_kind === "operator")).toEqual([]);
    } finally {
      await admin().execute(sql`select * from set_global_kill_switch('off', 'ops:global', 'done')`);
    }
  });

  // Independent review (opus), F2: "was a row written by this call" is decided under the gate.
  it("race: concurrent locks, then concurrent unlocks, of one account write each row once, with one event per row", async () => {
    const acct = await createOrg(admin(), "Y", "platform");
    const child = await createOrg(admin(), "Y1", "seller", acct);
    for (const [fn, kind, state] of [
      ["lock_account", "account_locked", "on"],
      ["unlock_account", "account_unlocked", "off"],
    ] as const)
      for (let round = 0; round < 3; round += 1) {
        const before = ((await switchRows(acct)) ?? 0) + ((await switchRows(child)) ?? 0);
        const results = await Promise.all(
          Array.from({ length: 4 }, () =>
            queryRows<Row>(
              admin(),
              sql`select * from ${sql.identifier(fn)}(${acct}::uuid, ${LABEL}, 'race')`,
            ),
          ),
        );
        const returned = results.flat();
        const after = ((await switchRows(acct)) ?? 0) + ((await switchRows(child)) ?? 0);
        // The first round writes one row per org; later rounds find the state and write nothing.
        expect(after - before).toBe(round === 0 ? 2 : 0);
        expect(returned).toHaveLength(after - before);
        expect(returned.every((r) => r.state === state)).toBe(true);
        expect(((await events(acct, kind)) ?? 0) + ((await events(child, kind)) ?? 0)).toBe(2);
      }
  });

  it("unlock: an off row for each locked org and no other; the user can switch again and still learns nothing of the operator", async () => {
    await set("B", "on"); // B's own switch must survive the unlock of X
    const written = await unlock(account, "cleared after review 4711");
    expect(written.map((r) => r.org_id).sort()).toEqual(
      [account, ten.W1.org, ten.W1.org, ten.W2.org].sort(),
    );
    for (const org of [account, ten.W1.org, ten.W2.org]) {
      expect(await locked(org)).toBe(false);
      expect(await events(org, "account_unlocked")).toBe(1);
    }
    expect(await covers("B")).toBe("org");
    expect(await events(ten.B.org, "account_unlocked")).toBe(0);
    expect(await unlock(account)).toEqual([]); // nothing is locked: nothing is written
    // 0045 (spec §5.3): W1's own "on" from before the lock is restored by the unlock.
    expect(await covers("W1")).toBe("org");

    // "off" asked now: the current row is the operator's, shown without its label and reason.
    const [cur] = await set("W2", "off");
    expect([cur?.state, cur?.actor_kind, cur?.actor_label, cur?.reason]).toEqual([
      "off",
      "operator",
      null,
      "set by the operator",
    ]);
    expect(await tenantView("W2")).not.toMatch(/(report|review) 4711/);
    const status = await withOrg(app, ten.W2.org, (tx) => readKillSwitchStatus(tx, ten.W2.org));
    expect(status.org.state).toBe("off");
    // `since` is the time of the unlock's own row.
    const at = await queryRows<{ t: Date | string }>(
      admin(),
      sql`select occurred_at as t from kill_switches where id = ${written.find((r) => r.org_id === ten.W2.org)?.id ?? ""}::uuid`,
    );
    expect(status.org.since?.getTime()).toBe(new Date(at[0]?.t ?? 0).getTime());
    // The account (parent) reads its workspace's state, again without reason or label.
    const fromAccount = await withOrg(app, account, (tx) =>
      queryRows(tx, sql`select * from kill_switch_state(${ten.W2.org}::uuid)`),
    );
    expect(JSON.stringify(fromAccount)).not.toMatch(/(report|review) 4711/);
    expect(fromAccount.length).toBeGreaterThan(0);
    // And the user's own switch works again.
    const [on] = await set("W2", "on");
    expect([on?.state, on?.actor_kind, on?.reason]).toEqual(["on", "user", "customer reason"]);
  });
});

// REAL POSTGRES: migration 0045 (ADR-005 §2.4; docs/lev-012/spec.md §5.3, founder 2/12/2026):
// an unlock restores the customer's own org switch. Two tenants without a parent (A, B) and an
// account X with two workspaces (W1, W2); every tenant has its own sites.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, readKillSwitchStatus, withOrg } from "../src/index.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type Row = Record<
  "org_id" | "state" | "actor_kind" | "actor_user_id" | "actor_label" | "reason",
  string | null
>;
type K = "A" | "B" | "W1" | "W2";
const LABEL = "ops:on-call";
const OPS_REASON = "abuse report 4711, internal note";

describePg("unlock restores the customer's org switch (0045, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let account: string;
  const ten = {} as Record<K, Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    account = await createOrg(pgx.admin, "X", "platform");
    for (const k of ["A", "B", "W1", "W2"] as const) {
      const org = k.startsWith("W")
        ? await createOrg(pgx.admin, k, "seller", account)
        : await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const lock = (org: string) =>
    queryRows<Row>(
      pgx.admin,
      sql`select * from lock_account(${org}::uuid, ${LABEL}, ${OPS_REASON})`,
    );
  const unlock = (org: string) =>
    queryRows<Row>(
      pgx.admin,
      sql`select * from unlock_account(${org}::uuid, ${LABEL}, 'cleared after review 4711')`,
    );
  const locked = async (org: string) =>
    (await queryRows<{ l: boolean }>(pgx.admin, sql`select org_locked(${org}::uuid) as l`))[0]?.l;
  const set = (k: K, state: string, reason: string) =>
    withOrg(app, ten[k].org, (tx) =>
      queryRows<Row>(
        tx,
        sql`select * from set_kill_switch('org', null, ${state}, ${ten[k].user}::uuid, ${reason})`,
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
    (await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from ${where}`))[0]?.n;
  const events = (org: string) =>
    count(sql`auth_events where org_id = ${org} and kind = 'account_unlocked'`);
  /** The org-switch rows of an org, oldest first, as "state/actor". */
  const history = async (org: string) =>
    (
      await queryRows<{ h: string }>(
        pgx.admin,
        sql`select state || '/' || actor_kind as h from kill_switches
            where scope = 'org' and org_id = ${org}::uuid order by seq`,
      )
    ).map((r) => r.h);
  const tenantView = (k: K) =>
    withOrg(app, ten[k].org, async (tx) =>
      JSON.stringify([
        await queryRows(tx, sql`select state, actor_kind, actor_label, reason from kill_switches`),
        await queryRows(tx, sql`select * from kill_switch_state(${ten[k].org}::uuid)`),
        await readKillSwitchStatus(tx, ten[k].org),
      ]),
    );

  it("(a), (b), (d), (e): on before the lock is on after the unlock, with the customer's user and reason; off stays off; each workspace gets its own state; another tenant is untouched", async () => {
    await set("W1", "on", "W1 stops its agents");
    await set("A", "on", "A's own stop");
    expect((await lock(account)).length).toBe(3);
    expect([await locked(ten.W1.org), await locked(ten.W2.org)]).toEqual([true, true]);

    const written = await unlock(account);
    // One "off" of the operator per org, and the repeated "on" for W1 only, right after its "off".
    expect(written.map((r) => `${r.org_id ?? ""}:${r.state ?? ""}/${r.actor_kind ?? ""}`)).toEqual([
      ...[account, ten.W1.org, ten.W2.org]
        .sort()
        .flatMap((o) => [`${o}:off/operator`, ...(o === ten.W1.org ? [`${o}:on/user`] : [])]),
    ]);
    const restored = written.find((r) => r.state === "on");
    expect([restored?.actor_user_id, restored?.actor_label, restored?.reason]).toEqual([
      ten.W1.user,
      null,
      "W1 stops its agents",
    ]);
    expect(await history(ten.W1.org)).toEqual([
      "on/user",
      "on/operator",
      "off/operator",
      "on/user",
    ]);
    expect(await history(ten.W2.org)).toEqual(["on/operator", "off/operator"]);
    for (const org of [account, ten.W1.org, ten.W2.org]) {
      expect(await locked(org)).toBe(false);
      expect(await events(org)).toBe(1); // one event per org unlocked, not per row
    }
    // (a) W1 is still stopped, by its own switch; (b) W2 and the account are not.
    expect(await covers("W1")).toBe("org");
    expect(await covers("W2")).toBeNull();
    const status = await withOrg(app, ten.W1.org, (tx) => readKillSwitchStatus(tx, ten.W1.org));
    expect(status.org.state).toBe("on");
    // (e) A's own switch and B: untouched, no row of the operator, no event.
    expect(await history(ten.A.org)).toEqual(["on/user"]);
    expect(await history(ten.B.org)).toEqual([]);
    expect(await covers("A")).toBe("org");
    expect(await covers("B")).toBeNull();
    expect(await events(ten.A.org)).toBe(0);
    // A second unlock writes nothing.
    expect(await unlock(account)).toEqual([]);
    expect((await history(ten.W1.org)).length).toBe(4);
  });

  it("(f) the tenant reads its own reason again and still nothing of the operator; its user can switch the restored switch off", async () => {
    const view = await tenantView("W1");
    expect(view).toContain("W1 stops its agents");
    expect(view).not.toMatch(/(report|review) 4711/);
    expect(view).not.toContain(LABEL);
    const [off] = await set("W1", "off", "W1 resumes");
    expect([off?.state, off?.actor_kind]).toEqual(["off", "user"]);
    expect(await covers("W1")).toBeNull();
  });

  it("(c) lock, unlock, lock, unlock: the state before each lock comes back, never an older one", async () => {
    // W1 is off now (its user switched it off after a restored "on"); W2 turns its own on.
    await set("W2", "on", "W2 pauses");
    for (let round = 0; round < 2; round += 1) {
      expect((await lock(account)).length).toBe(3);
      expect([await covers("W1"), await covers("W2")]).toEqual(["org", "org"]);
      const written = await unlock(account);
      expect(written.filter((r) => r.state === "on").map((r) => [r.org_id, r.reason])).toEqual([
        [ten.W2.org, "W2 pauses"],
      ]);
      expect([await covers("W1"), await covers("W2")]).toEqual([null, "org"]);
      expect([await locked(ten.W1.org), await locked(ten.W2.org)]).toEqual([false, false]);
    }
    // An earlier "on" of W1 (before its user's "off") is never brought back.
    expect((await history(ten.W1.org)).at(-1)).toBe("off/operator");
    expect(await history(ten.B.org)).toEqual([]);
  });

  it("concurrent unlocks restore once: one 'off' and one 'on' for the org that was on", async () => {
    await lock(account);
    const before = (await history(ten.W2.org)).length;
    const results = await Promise.all(Array.from({ length: 4 }, () => unlock(account)));
    expect(results.flat().filter((r) => r.org_id === ten.W2.org).length).toBe(2);
    expect((await history(ten.W2.org)).slice(before)).toEqual(["off/operator", "on/user"]);
    expect(await covers("W2")).toBe("org");
  });
});

// REAL POSTGRES: migration 0141, the move (issue #1570 part C; ADR-030 D-t5, ADR-029 D-d4), under
// role levyrail_app. A team or a guild live under another org's account moves to the org that
// binds it: the team row released `moved` there (the guild's account revoked `moved`), one
// `connector.moved` event for that org, and a Teams account revoked `moved` once it has no team
// left. Every case makes its own tenants, each with its own site, agent, user
// and session.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, connectConnectorBinding, revokeConnectorAccount, withOrg } from "../src/index.js";
import { connectFlow } from "./connector-flow-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("connector bindings: the Teams and Discord move (0141, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;
  // tenants and teams are global: each case has its own
  const TENANT = (k: number) =>
    `${String(n * 1000 + k).padStart(8, "0")}-2222-4000-8000-000000000000`;
  const TEAM = (k: number) =>
    `${String(n * 1000 + k).padStart(8, "0")}-3333-4000-8000-000000000000`;
  const GUILD = (k: number) => `2${String(n * 1000 + k).padStart(17, "0")}`;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  type Four = [DelegatedTenant, DelegatedTenant, DelegatedTenant, DelegatedTenant];
  /** `count` tenants of this case; a caller destructures exactly `count`. */
  const tenants = async (count: 1 | 2 | 3 | 4): Promise<Four> => {
    const k = String(++n);
    const out: DelegatedTenant[] = [];
    for (let i = 0; i < count; i++)
      out.push(await delegatedTenant(pgx, `Mv${"ABCD"[i]}${k}`, 1_000_000n));
    return out as Four;
  };
  const bind = async (t: DelegatedTenant, host: string, objectIds: readonly string[]) =>
    connectConnectorBinding(app, t.org, {
      stateHash: await connectFlow(pgx, t.org, t.user, "teams"),
      id: crypto.randomUUID(),
      userId: t.user,
      provider: "teams",
      label: "Bot",
      host,
      objectIds,
    });
  const live = async (t: DelegatedTenant, host: string, objectIds: readonly string[]) => {
    const r = await bind(t, host, objectIds);
    if (r === null) throw new Error("no account");
    return r;
  };
  const account = async (id: string) => {
    const [r] = await admin<{ live: boolean; by: string | null; reason: string | null }>(
      sql`select revoked_at is null as live, revoked_by_user_id as by, revoked_reason as reason
          from connector_accounts where id = ${id}::uuid`,
    );
    return r;
  };
  const teams = (t: DelegatedTenant) =>
    admin<{ object_id: string; live: boolean; reason: string | null }>(
      sql`select object_id, released_at is null as live, released_reason as reason
          from connector_account_objects where org_id = ${t.org}::uuid order by object_id`,
    );
  /** The events the tenant role reads under its own org. */
  const events = (t: DelegatedTenant) =>
    withOrg(app, t.org, (tx) =>
      queryRows<{ org_id: string; account_id: string; kind: string; reason: string }>(
        tx,
        sql`select org_id, account_id, kind, reason from connector_account_events order by occurred_at`,
      ),
    );

  it("a named team moves: released `moved` under the old org, one event it alone reads; its other team stays", async () => {
    const [a, b] = await tenants(2);
    const a1 = await live(a, TENANT(1), [TEAM(1), TEAM(2)]);
    const b1 = await live(b, TENANT(1), [TEAM(1), TEAM(3)]);
    expect(b1).toMatchObject({ provider: "teams", host: TENANT(1), revokedAt: null });
    expect(await teams(a)).toEqual([
      { object_id: TEAM(1), live: false, reason: "moved" },
      { object_id: TEAM(2), live: true, reason: null },
    ]);
    expect(await teams(b)).toEqual([
      { object_id: TEAM(1), live: true, reason: null },
      { object_id: TEAM(3), live: true, reason: null },
    ]);
    // A keeps a team: its account stays live
    expect(await account(a1.id)).toEqual({ live: true, by: null, reason: null });
    expect(await events(a)).toEqual([
      { org_id: a.org, account_id: a1.id, kind: "connector.moved", reason: "owner_connect" },
    ]);
    // the mover is not told of the other org: no event of its own, none of A's under RLS
    expect(await events(b)).toEqual([]);
    // the released row and the moved one under B are the same team, once live
    const [c] = await admin<{ c: number }>(
      sql`select count(*)::int as c from connector_account_objects
          where object_id = ${TEAM(1)} and host = ${TENANT(1)} and released_at is null`,
    );
    expect(c?.c).toBe(1);
  });

  it("the last team moving revokes the old account `moved` by no person; several old orgs each get one event", async () => {
    const [a, b, c] = await tenants(3);
    const a1 = await live(a, TENANT(1), [TEAM(1), TEAM(2)]);
    const b1 = await live(b, TENANT(1), [TEAM(3)]);
    const c1 = await live(c, TENANT(1), [TEAM(1), TEAM(2), TEAM(3), TEAM(4)]);
    expect(await account(a1.id)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await account(b1.id)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await account(c1.id)).toEqual({ live: true, by: null, reason: null });
    expect(await teams(a)).toEqual([
      { object_id: TEAM(1), live: false, reason: "moved" },
      { object_id: TEAM(2), live: false, reason: "moved" },
    ]);
    // one event per old account, however many of its teams moved
    expect(await events(a)).toEqual([
      { org_id: a.org, account_id: a1.id, kind: "connector.moved", reason: "owner_connect" },
    ]);
    expect(await events(b)).toEqual([
      { org_id: b.org, account_id: b1.id, kind: "connector.moved", reason: "owner_connect" },
    ]);
    expect(await events(c)).toEqual([]);
    // the moved-away org may bind the tenant again, and a moved account is never revoked twice
    await expect(
      revokeConnectorAccount(app, a.org, { userId: a.user, accountId: a1.id }),
    ).resolves.toBeDefined();
    expect(await account(a1.id)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await live(a, TENANT(1), [TEAM(5)])).toMatchObject({ host: TENANT(1) });
  });

  it("a team of the same id under another tenant does not move; the org's own team is its own conflict", async () => {
    const [a, b] = await tenants(2);
    const a1 = await live(a, TENANT(1), [TEAM(1)]);
    await live(b, TENANT(2), [TEAM(1)]);
    expect(await account(a1.id)).toEqual({ live: true, by: null, reason: null });
    expect(await teams(a)).toEqual([{ object_id: TEAM(1), live: true, reason: null }]);
    expect(await events(a)).toEqual([]);
  });

  it("a revoke releases `revoked`; `moved` is the move's alone, and so is a revoke by no person", async () => {
    const [a] = await tenants(1);
    const a1 = await live(a, TENANT(1), [TEAM(1), TEAM(2)]);
    const obj = (set: string, team: number) =>
      admin(
        sql.raw(
          `update connector_account_objects set ${set} where account_id = '${a1.id}' and object_id = '${TEAM(team)}'`,
        ),
      );
    // the owner releasing a row naming `moved` outside the move gets `revoked`
    await obj("released_at = now(), released_reason = 'moved'", 1);
    // ... and one naming no reason too
    await obj("released_at = now()", 2);
    expect(await teams(a)).toEqual([
      { object_id: TEAM(1), live: false, reason: "revoked" },
      { object_id: TEAM(2), live: false, reason: "revoked" },
    ]);
    const b1 = await live(a, TENANT(2), [TEAM(3)]);
    // a revoke by no person, `moved`, outside the move: refused
    await expectDbError(
      admin(
        sql`update connector_accounts set revoked_at = now(), revoked_reason = 'moved'
            where id = ${b1.id}::uuid`,
      ),
      /only change is the revoke|connector_accounts_revoked/,
    );
    // the flag alone, in the owner's own transaction, moves nothing but a Teams account
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.connector_move', 'on', true)`);
        await tx.execute(
          sql`update connector_accounts set label = 'x', revoked_at = now(), revoked_reason = 'moved'
              where id = ${b1.id}::uuid`,
        );
      }),
      /only change is the revoke|connector_accounts_revoked/,
    );
    await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: b1.id });
    expect(await account(b1.id)).toEqual({ live: false, by: a.user, reason: null });
    expect(await teams(a)).toContainEqual({ object_id: TEAM(3), live: false, reason: "revoked" });
    // the tenant role writes no event
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        queryRows(
          tx,
          sql`insert into connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
              values (gen_random_uuid(), ${a.org}::uuid, ${b1.id}::uuid, 'connector.moved',
                      'owner_connect', now())`,
        ),
      ),
      /permission denied/,
    );
    // a moved event names its own reason
    await expectDbError(
      admin(
        sql`insert into connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${b1.id}::uuid, 'connector.moved',
                    'invalid_grant', now())`,
      ),
      /connector_account_events_kind_reason/,
    );
  });

  it("a teams bind runs only in READ COMMITTED, and nothing is written otherwise", async () => {
    const [a, b] = await tenants(2);
    await live(a, TENANT(1), [TEAM(1)]);
    const flow = await connectFlow(pgx, b.org, b.user, "teams");
    await expectDbError(
      app.transaction(
        async (tx) => {
          await tx.execute(sql`select set_config('app.org_id', ${b.org}, true)`);
          await tx.execute(
            sql`select connect_connector_binding(${flow}, gen_random_uuid(), ${b.user}::uuid, 'teams', 'Bot',
                ${TENANT(1)}, array[${TEAM(1)}]::text[])`,
          );
        },
        { isolationLevel: "repeatable read" },
      ),
      /only in a READ COMMITTED transaction/,
    );
    expect(await teams(a)).toEqual([{ object_id: TEAM(1), live: true, reason: null }]);
    expect(await teams(b)).toEqual([]);
  });

  it("two crossing moves of the same teams: the second waits for the first, then moves them on", async () => {
    const [a, b, c, d] = await tenants(4);
    const a1 = await live(a, TENANT(1), [TEAM(1)]);
    const b1 = await live(b, TENANT(1), [TEAM(2)]);
    // C's move is held open after the function returns; D's crossing move starts meanwhile
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let moved = () => {};
    const cMoved = new Promise<void>((r) => {
      moved = r;
    });
    const cFlow = await connectFlow(pgx, c.org, c.user, "teams");
    const cTx = app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${c.org}, true)`);
      const [r] = await queryRows<{ id: string | null; flag: string }>(
        tx,
        sql`select (connect_connector_binding(${cFlow}, gen_random_uuid(), ${c.user}::uuid, 'teams', 'Bot',
              ${TENANT(1)}, array[${TEAM(1)}, ${TEAM(2)}]::text[])).id as id,
              current_setting('levyrail.connector_move', true) as flag`,
      );
      moved();
      await gate;
      return r;
    });
    await cMoved;
    let dDone = false;
    const dBind = bind(d, TENANT(1), [TEAM(2), TEAM(1)]).finally(() => {
      dDone = true;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(dDone).toBe(false);
    release();
    const [c1, d1] = await Promise.all([cTx, dBind]);
    // the move's own flag is off again when the function returns
    expect(c1?.flag).toBe("off");
    if (c1?.id == null || d1 === null) throw new Error("no account");
    const rows = await admin<{ object_id: string; org_id: string }>(
      sql`select object_id, org_id from connector_account_objects
          where host = ${TENANT(1)} and released_at is null order by object_id`,
    );
    expect(rows).toEqual([
      { object_id: TEAM(1), org_id: d.org },
      { object_id: TEAM(2), org_id: d.org },
    ]);
    expect(await account(d1.id)).toEqual({ live: true, by: null, reason: null });
    expect(await account(c1.id)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await account(a1.id)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await account(b1.id)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await events(c)).toHaveLength(1);
  });

  const guild = async (t: DelegatedTenant, host: string) =>
    connectConnectorBinding(app, t.org, {
      stateHash: await connectFlow(pgx, t.org, t.user, "discord"),
      id: crypto.randomUUID(),
      userId: t.user,
      provider: "discord",
      label: "Bot",
      host,
      objectIds: null,
    });

  it("Discord (D-d4): a guild moves; the old account is revoked `moved` by no person, one event its org alone reads", async () => {
    const [a, b] = await tenants(2);
    const a1 = await guild(a, GUILD(1));
    const a2 = await guild(a, GUILD(2));
    if (a1 === null || a2 === null) throw new Error("no account");
    const b1 = await guild(b, GUILD(1));
    expect(b1).toMatchObject({ provider: "discord", host: GUILD(1), revokedAt: null });
    expect(await account(a1.id)).toEqual({ live: false, by: null, reason: "moved" });
    // A's other guild stays
    expect(await account(a2.id)).toEqual({ live: true, by: null, reason: null });
    expect(await events(a)).toEqual([
      { org_id: a.org, account_id: a1.id, kind: "connector.moved", reason: "owner_connect" },
    ]);
    expect(await events(b)).toEqual([]);
    const [c] = await admin<{ c: number }>(
      sql`select count(*)::int as c from connector_accounts
          where provider = 'discord' and host = ${GUILD(1)} and revoked_at is null`,
    );
    expect(c?.c).toBe(1);
    // and back: B's account moves to A; A's own live guild is still the org's own conflict
    expect(await guild(a, GUILD(1))).toMatchObject({ host: GUILD(1) });
    if (b1 === null) throw new Error("no account");
    expect(await account(b1.id)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await events(b)).toHaveLength(1);
    await expect(guild(a, GUILD(2))).rejects.toMatchObject({ name: "ConnectorAccountExists" });
    // a moved Discord account is revoked once: a person's later revoke changes nothing
    await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: a1.id });
    expect(await account(a1.id)).toEqual({ live: false, by: null, reason: "moved" });
  });

  it("Discord: two installs of one guild at once: the second waits for the first, then moves it", async () => {
    const [a, b] = await tenants(2);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = () => {};
    const aHeld = new Promise<void>((r) => {
      held = r;
    });
    const aFlow = await connectFlow(pgx, a.org, a.user, "discord");
    const aTx = app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${a.org}, true)`);
      const [r] = await queryRows<{ id: string }>(
        tx,
        sql`select (connect_connector_binding(${aFlow}, gen_random_uuid(), ${a.user}::uuid, 'discord', 'Bot',
              ${GUILD(1)}, null)).id as id`,
      );
      held();
      await gate;
      return r?.id;
    });
    await aHeld;
    let bDone = false;
    const bBind = guild(b, GUILD(1)).finally(() => {
      bDone = true;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(bDone).toBe(false);
    release();
    const [a1, b1] = await Promise.all([aTx, bBind]);
    if (a1 === undefined || b1 === null) throw new Error("no account");
    expect(await account(a1)).toEqual({ live: false, by: null, reason: "moved" });
    expect(await account(b1.id)).toEqual({ live: true, by: null, reason: null });
  });

  it("one org binding the same guild or tenant twice at once: the second is the org's own conflict, never the no-row answer", async () => {
    const [a] = await tenants(1);
    for (const [provider, host, ids] of [
      ["discord", GUILD(7), null],
      ["teams", TENANT(7), [TEAM(7)]],
    ] as const) {
      let release = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let held = () => {};
      const first = new Promise<void>((r) => {
        held = r;
      });
      const [flow1, flow2] = [
        await connectFlow(pgx, a.org, a.user, provider),
        await connectFlow(pgx, a.org, a.user, provider),
      ];
      const tx = app.transaction(async (t) => {
        await t.execute(sql`select set_config('app.org_id', ${a.org}, true)`);
        await t.execute(
          sql`select connect_connector_binding(${flow1}, gen_random_uuid(), ${a.user}::uuid, ${provider}, 'Bot',
                ${host}, ${ids === null ? sql`null` : sql`array[${ids[0]}]`}::text[])`,
        );
        held();
        await gate;
      });
      await first;
      const second = connectConnectorBinding(app, a.org, {
        stateHash: flow2,
        id: crypto.randomUUID(),
        userId: a.user,
        provider,
        label: "Bot",
        host,
        objectIds: ids,
      });
      const refused = expect(second).rejects.toMatchObject({ name: "ConnectorAccountExists" });
      // the second waits for the first's lock, then sees its committed account
      await new Promise((r) => setTimeout(r, 200));
      release();
      await tx;
      await refused;
    }
  });

  it("erasure of an org whose account moved away, and of the mover; the other tenant is untouched", async () => {
    const [a, b] = await tenants(2);
    const a1 = await live(a, TENANT(1), [TEAM(1)]);
    await live(b, TENANT(1), [TEAM(1), TEAM(2)]);
    const erase = async (t: DelegatedTenant) => {
      const [p] = await admin<{ person: string }>(
        sql`select person_id as person from users where id = ${t.user}::uuid`,
      );
      if (p === undefined) throw new Error("no person");
      await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [t.org]); // prettier-ignore
      await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [p.person]); // prettier-ignore
    };
    await erase(a);
    expect(await teams(a)).toEqual([]);
    const [r] = await admin<{ host: string; label: string; by: string | null; reason: string }>(
      sql`select host, label, revoked_by_user_id as by, revoked_reason as reason
          from connector_accounts where id = ${a1.id}::uuid`,
    );
    expect(r).toEqual({
      host: "00000000-0000-0000-0000-000000000000",
      label: "erased",
      by: null,
      reason: "moved",
    });
    // A's event survives the erasure of its account
    expect(await events(a)).toHaveLength(1);
    expect(await teams(b)).toEqual([
      { object_id: TEAM(1), live: true, reason: null },
      { object_id: TEAM(2), live: true, reason: null },
    ]);
    await erase(b);
    expect(await teams(b)).toEqual([]);
  });
});

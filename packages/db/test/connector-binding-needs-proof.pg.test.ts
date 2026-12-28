// REAL POSTGRES: a connector binding is not proof of ownership. The database function that binds a
// Discord guild or a Teams tenant to an org (`connect_connector_binding`, executable by the tenant
// role) takes the caller's word for the guild or team it names: it checks the caller's own org and
// user, nothing about the guild. So an org that names the guild another org holds, with no proof
// that it owns it, takes the guild over: the other org's account is revoked `moved` and its checks
// through that guild stop. The proof (a consumed connect flow bound to the session and the org)
// belongs where the binding is completed, not only in a route that does not exist yet.
//
// These cases are RED until the completion needs that proof. They name no signature: whatever the
// fix makes of the call, a bare call by another org must leave the holder's account live and give
// the caller no account for the guild or team. Every case makes its own two tenants, each with
// its own site, agent, user and session.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, connectConnectorBinding } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("connector bindings need proof of ownership (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;
  // guilds, tenants and teams are global: each case has its own
  const GUILD = (k: number) => `3${String(n * 1000 + k).padStart(17, "0")}`;
  const TENANT = (k: number) =>
    `${String(n * 1000 + k).padStart(8, "0")}-4444-4000-8000-000000000000`;
  const TEAM = (k: number) =>
    `${String(n * 1000 + k).padStart(8, "0")}-5555-4000-8000-000000000000`;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `Pa${k}`, 1_000_000n),
      await delegatedTenant(pgx, `Pb${k}`, 1_000_000n),
    ];
  };
  const bindDiscord = (t: DelegatedTenant, guild: string) =>
    connectConnectorBinding(app, t.org, {
      id: crypto.randomUUID(),
      userId: t.user,
      provider: "discord",
      label: "Bot",
      host: guild,
      objectIds: null,
    });
  const bindTeams = (t: DelegatedTenant, tenant: string, teams: readonly string[]) =>
    connectConnectorBinding(app, t.org, {
      id: crypto.randomUUID(),
      userId: t.user,
      provider: "teams",
      label: "Bot",
      host: tenant,
      objectIds: teams,
    });
  /** What a call does: the account it returns, or the error it raises. Either may be the fix. */
  const attempt = async <T>(call: Promise<T | null>): Promise<{ account: T | null }> => {
    try {
      return { account: await call };
    } catch {
      return { account: null };
    }
  };
  const live = (org: string, host: string) =>
    admin<{ id: string }>(
      sql`select id from connector_accounts
          where org_id = ${org}::uuid and host = ${host} and revoked_at is null`,
    );
  const moveEvents = (org: string) =>
    admin<{ kind: string }>(
      sql`select kind from connector_account_events
          where org_id = ${org}::uuid and reason = 'moved'`,
    );

  it("another org's bare call for a guild that B holds gives A no account, and B's account stays live", async () => {
    const [a, b] = await pair();
    const held = await bindDiscord(b, GUILD(1));
    expect(held, "B binds its own guild").not.toBeNull();
    expect(await live(b.org, GUILD(1))).toHaveLength(1);

    const taken = await attempt(bindDiscord(a, GUILD(1)));

    expect(taken.account, "A has no proof of owning B's guild").toBeNull();
    expect(await live(a.org, GUILD(1))).toEqual([]);
    expect(await live(b.org, GUILD(1))).toHaveLength(1);
    expect(await moveEvents(b.org), "nothing was moved away from B").toEqual([]);
  });

  it("another org's bare call for a Teams team that B holds does not release B's team", async () => {
    const [a, b] = await pair();
    const held = await bindTeams(b, TENANT(1), [TEAM(1), TEAM(2)]);
    expect(held, "B binds its own teams").not.toBeNull();

    const taken = await attempt(bindTeams(a, TENANT(1), [TEAM(1)]));

    expect(taken.account, "A has no proof of owning B's team").toBeNull();
    const teams = await admin<{ org_id: string; object_id: string; live: boolean }>(
      sql`select org_id, object_id, released_at is null as live
          from connector_account_objects
          where object_id in (${TEAM(1)}, ${TEAM(2)}) order by org_id, object_id`,
    );
    expect(
      teams.filter((t) => t.org_id === a.org),
      "A holds no team",
    ).toEqual([]);
    expect(
      teams.filter((t) => t.org_id === b.org).map((t) => [t.object_id, t.live]),
      "B keeps both of its teams",
    ).toEqual([
      [TEAM(1), true],
      [TEAM(2), true],
    ]);
    expect(await moveEvents(b.org)).toEqual([]);
  });
});

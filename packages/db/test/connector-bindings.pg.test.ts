// REAL POSTGRES: migration 0138, connector bindings (issue #1570 part B; ADR-029 §2.3-2.4,
// ADR-030 §2.3-2.4), under role levyrail_app. Every case makes its own two tenants (A, B), each
// with its own site, agent, user and session.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ConnectorAccountExists,
  ConnectorAccountInvalid,
  type Db,
  connectConnectorBinding,
  connectorSecretFor,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg(
  "connector bindings: Discord guilds, Teams tenants and teams (0138, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    let n = 0;
    // guilds, tenants and teams are global: each case (one pair) has its own
    const GUILD = (k: number) => `1${String(n * 1000 + k).padStart(17, "0")}`;
    const TENANT = (k: number) =>
      `${String(n * 1000 + k).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const TEAM = (k: number) =>
      `${String(n * 1000 + k).padStart(8, "0")}-1111-4000-8000-000000000000`;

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
        await delegatedTenant(pgx, `BdA${k}`, 1_000_000n),
        await delegatedTenant(pgx, `BdB${k}`, 1_000_000n),
      ];
    };
    const bind = (
      t: DelegatedTenant,
      provider: "discord" | "teams",
      host: string,
      objectIds: readonly string[] | null = null,
    ) =>
      connectConnectorBinding(app, t.org, {
        id: crypto.randomUUID(),
        userId: t.user,
        provider,
        label: "Bot",
        host,
        objectIds,
      });
    const accounts = (t: DelegatedTenant) =>
      admin<{ provider: string; host: string; live: boolean }>(
        sql`select provider, host, revoked_at is null as live from connector_accounts
            where org_id = ${t.org}::uuid order by created_at, host`,
      );
    const teams = (t: DelegatedTenant) =>
      admin<{ object_id: string; live: boolean }>(
        sql`select object_id, released_at is null as live from connector_account_objects
            where org_id = ${t.org}::uuid order by created_at, object_id`,
      );
    /** What the tenant role sees of the team rows, under its own org. */
    const seen = (t: DelegatedTenant) =>
      withOrg(app, t.org, (tx) =>
        queryRows<{ org_id: string; object_id: string }>(
          tx,
          sql`select org_id, object_id from connector_account_objects order by object_id`,
        ),
      );

    it("a guild is bound to one org at a time: another org gets no row and nothing is written", async () => {
      const [a, b] = await pair();
      const a1 = await bind(a, "discord", GUILD(1));
      await bind(a, "discord", GUILD(2));
      expect(a1).toMatchObject({ provider: "discord", host: GUILD(1), revokedAt: null });
      // B naming A's guild: the fixed answer, and no row of B's, no change of A's
      expect(await bind(b, "discord", GUILD(1))).toBeNull();
      expect(await accounts(b)).toEqual([]);
      expect(await accounts(a)).toEqual([
        { provider: "discord", host: GUILD(1), live: true },
        { provider: "discord", host: GUILD(2), live: true },
      ]);
      // B's own guild binds
      expect(await bind(b, "discord", GUILD(3))).toMatchObject({ host: GUILD(3) });
      // A's own second bind of its live guild is the org's own conflict, not the generic answer
      await expect(bind(a, "discord", GUILD(1))).rejects.toBeInstanceOf(ConnectorAccountExists);
      if (a1 === null) throw new Error("no account");
      // only the two cross-org keys give the fixed answer: an id already taken raises
      await expect(
        connectConnectorBinding(app, b.org, {
          id: a1.id,
          userId: b.user,
          provider: "discord",
          label: "Bot",
          host: GUILD(4),
          objectIds: null,
        }),
      ).rejects.toBeInstanceOf(ConnectorAccountExists);
      // once A revokes, B may bind it
      await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: a1.id });
      expect(await bind(b, "discord", GUILD(1))).toMatchObject({ host: GUILD(1), revokedAt: null });
    });

    it("a team is bound to one org at a time; a tenant may be bound by several orgs for different teams", async () => {
      const [a, b] = await pair();
      const a1 = await bind(a, "teams", TENANT(1), [TEAM(1), TEAM(2)]);
      expect(a1).toMatchObject({ provider: "teams", host: TENANT(1) });
      // B naming one team of A's, among its own: no row, nothing written
      expect(await bind(b, "teams", TENANT(1), [TEAM(3), TEAM(2)])).toBeNull();
      expect(await accounts(b)).toEqual([]);
      expect(await teams(b)).toEqual([]);
      // B with another team of the same tenant binds
      expect(await bind(b, "teams", TENANT(1), [TEAM(3)])).toMatchObject({ host: TENANT(1) });
      expect(await teams(a)).toEqual([
        { object_id: TEAM(1), live: true },
        { object_id: TEAM(2), live: true },
      ]);
      // each org reads its own team rows only
      expect(await seen(a)).toEqual([
        { org_id: a.org, object_id: TEAM(1) },
        { org_id: a.org, object_id: TEAM(2) },
      ]);
      expect(await seen(b)).toEqual([{ org_id: b.org, object_id: TEAM(3) }]);
      await expect(bind(a, "teams", TENANT(1), [TEAM(9)])).rejects.toBeInstanceOf(
        ConnectorAccountExists,
      );
    });

    it("a revoke releases the account's teams in its transaction; the released team can be bound again", async () => {
      const [a, b] = await pair();
      const a1 = await bind(a, "teams", TENANT(2), [TEAM(1), TEAM(2)]);
      const b1 = await bind(b, "teams", TENANT(3), [TEAM(1)]);
      expect(await bind(b, "teams", TENANT(2), [TEAM(1)])).toBeNull();
      if (a1 === null || b1 === null) throw new Error("no account");
      await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: a1.id });
      expect(await teams(a)).toEqual([
        { object_id: TEAM(1), live: false },
        { object_id: TEAM(2), live: false },
      ]);
      // B's team of the same id under another tenant is untouched
      expect(await teams(b)).toEqual([{ object_id: TEAM(1), live: true }]);
      expect(await bind(b, "teams", TENANT(2), [TEAM(1)])).toMatchObject({ host: TENANT(2) });
      const [r] = await admin<{ ok: boolean }>(
        sql`select bool_and(o.released_at >= a.revoked_at) as ok from connector_account_objects o
            join connector_accounts a on a.id = o.account_id where o.account_id = ${a1.id}::uuid`,
      );
      expect(r?.ok).toBe(true);
    });

    it("every input check refuses, and nothing is stored", async () => {
      const [a] = await pair();
      const refused = async (p: Promise<unknown>) =>
        expect(p).rejects.toBeInstanceOf(ConnectorAccountInvalid);
      await refused(bind(a, "discord", GUILD(1), [TEAM(1)]));
      await refused(bind(a, "discord", "123"));
      await refused(bind(a, "discord", `${GUILD(1)}x`));
      await refused(bind(a, "teams", TENANT(1)));
      await refused(bind(a, "teams", TENANT(1), []));
      await refused(bind(a, "teams", TENANT(1), [TEAM(1), TEAM(1)]));
      await refused(bind(a, "teams", TENANT(1), [TEAM(1).replace(/^0/, "A")]));
      await refused(
        bind(
          a,
          "teams",
          TENANT(1),
          Array.from({ length: 51 }, (_, k) => TEAM(k + 1)),
        ),
      );
      await refused(bind(a, "teams", TENANT(1).replace(/^0/, "A"), [TEAM(1)]));
      await refused(
        connectConnectorBinding(app, a.org, {
          id: crypto.randomUUID(),
          userId: a.user,
          provider: "search_console" as "discord",
          label: "Bot",
          host: "sc-domain:example.com",
          objectIds: null,
        }),
      );
      await expectDbError(
        withOrg(app, a.org, (tx) =>
          queryRows(
            tx,
            sql`select connect_connector_binding(gen_random_uuid(), ${a.user}::uuid, 'teams', 'Bot',
                ${TENANT(1)}, array[${TEAM(1)}, null]::text[])`,
          ),
        ),
        /1 to 50 distinct teams/,
      );
      expect(
        await bind(
          a,
          "teams",
          TENANT(1),
          Array.from({ length: 50 }, (_, k) => TEAM(k + 1)),
        ),
      ).toMatchObject({ host: TENANT(1) });
      expect(await accounts(a)).toEqual([{ provider: "teams", host: TENANT(1), live: true }]);
      expect(await teams(a)).toHaveLength(50);
    });

    it("only a user of exactly the session's org binds; an agent key has no user", async () => {
      const [a, b] = await pair();
      await expect(
        connectConnectorBinding(app, a.org, {
          id: crypto.randomUUID(),
          userId: b.user,
          provider: "discord",
          label: "Bot",
          host: GUILD(1),
          objectIds: null,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(await accounts(a)).toEqual([]);
      expect(await accounts(b)).toEqual([]);
    });

    it("a Discord or Teams account holds no secret, whoever inserts it; the worker's secret read has no row", async () => {
      const [a, b] = await pair();
      const d = await bind(a, "discord", GUILD(1));
      const t = await bind(b, "teams", TENANT(1), [TEAM(1)]);
      if (d === null || t === null) throw new Error("no account");
      for (const [id, org] of [
        [d.id, a.org],
        [t.id, b.org],
      ] as const)
        await expectDbError(
          admin(
            sql`insert into connector_secrets (account_id, org_id, key_id, nonce, ciphertext)
                values (${id}::uuid, ${org}::uuid, 'k1', '\\x070707070707070707070707'::bytea,
                        decode(repeat('07', 40), 'hex'))`,
          ),
          /holds no secret/,
        );
      expect(await withOrg(app, a.org, (tx) => connectorSecretFor(tx, "discord", GUILD(1)))).toBeNull(); // prettier-ignore
      expect(await withOrg(app, b.org, (tx) => connectorSecretFor(tx, "teams", TENANT(1)))).toBeNull(); // prettier-ignore
      expect(await admin(sql`select 1 from connector_secrets where account_id in (${d.id}::uuid, ${t.id}::uuid)`)).toEqual([]); // prettier-ignore
    });

    it("a team row: the tenant role writes none; the owner cannot change, delete or add one beside the function", async () => {
      const [a, b] = await pair();
      const t = await bind(a, "teams", TENANT(1), [TEAM(1)]);
      const d = await bind(a, "discord", GUILD(1));
      if (t === null || d === null) throw new Error("no account");
      await expectDbError(
        withOrg(app, a.org, (tx) =>
          queryRows(tx, sql`update connector_account_objects set released_at = now()`),
        ),
        /permission denied/,
      );
      await expectDbError(
        withOrg(app, a.org, (tx) =>
          queryRows(
            tx,
            sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id)
                values (${t.id}::uuid, ${a.org}::uuid, 'teams', ${TENANT(1)}, ${TEAM(2)})`,
          ),
        ),
        /permission denied/,
      );
      const obj = (set: string) =>
        admin(sql.raw(`update connector_account_objects set ${set} where account_id = '${t.id}'`));
      await expectDbError(obj(`object_id = '${TEAM(5)}'`), /only change is the release/);
      await expectDbError(
        admin(sql`delete from connector_account_objects where account_id = ${t.id}::uuid`),
        /released, never deleted/,
      );
      await expectDbError(
        admin(sql`truncate connector_account_objects`),
        /append-only|truncate|not allowed/i,
      );
      // another org, provider or host than the account's: the same-tenant key
      for (const [org, provider, host, account] of [
        [b.org, "teams", TENANT(1), t.id],
        [a.org, "teams", TENANT(2), t.id],
        [a.org, "teams", GUILD(1), d.id],
      ] as const)
        await expectDbError(
          admin(
            sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id)
                values (${account}::uuid, ${org}::uuid, ${provider}, ${host}, ${TEAM(7)})`,
          ),
          /connector_account_objects_account_fk/,
        );
      await expectDbError(
        admin(
          sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id)
              values (${d.id}::uuid, ${a.org}::uuid, 'discord', ${GUILD(1)}, ${TEAM(7)})`,
        ),
        /connector_account_objects_provider/,
      );
      await obj("released_at = now()");
      await expectDbError(obj("released_at = now()"), /only change is the release/);
      // a released account's row cannot be added afterwards
      await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: t.id });
      await expectDbError(
        admin(
          sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id)
              values (${t.id}::uuid, ${a.org}::uuid, 'teams', ${TENANT(1)}, ${TEAM(8)})`,
        ),
        /a new row is live, of a live account/,
      );
    });

    it("erasure deletes the org's team rows and erases its bindings; the other tenant is untouched", async () => {
      const [a, b] = await pair();
      await bind(a, "teams", TENANT(1), [TEAM(1), TEAM(2)]);
      await bind(a, "discord", GUILD(1));
      await bind(b, "teams", TENANT(1), [TEAM(3)]);
      await bind(b, "discord", GUILD(2));
      const [p] = await admin<{ person: string }>(
        sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`bd${n}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${a.org}::uuid, 'Owner', p.id from p
          returning person_id as person`,
      );
      if (p === undefined) throw new Error("no person");
      await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
      await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [p.person]); // prettier-ignore
      expect(await teams(a)).toEqual([]);
      expect(await accounts(a)).toEqual([
        { provider: "teams", host: "00000000-0000-0000-0000-000000000000", live: false },
        { provider: "discord", host: "00000000000000000", live: false },
      ]);
      expect(await teams(b)).toEqual([{ object_id: TEAM(3), live: true }]);
      expect(await accounts(b)).toEqual([
        { provider: "teams", host: TENANT(1), live: true },
        { provider: "discord", host: GUILD(2), live: true },
      ]);
    });

    it("privileges: the bind function is the tenant role's; the trigger functions are nobody's", async () => {
      const rows = await admin<{ f: string; r: string }>(
        sql`select p.oid::regprocedure::text as f, coalesce(a.grantee::regrole::text, 'PUBLIC') as r
            from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           where p.proname in ('connect_connector_binding', 'guard_connector_account_object',
                               'connector_account_objects_follow', 'connector_secret_not_bound')
             and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner
           order by 1, 2`,
      );
      expect(rows).toEqual([
        { f: "connect_connector_binding(uuid,uuid,text,text,text,text[])", r: "levyrail_app" },
      ]);
    });
  },
);

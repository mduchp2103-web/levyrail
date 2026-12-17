// REAL POSTGRES: migration 0137, connector set B (levyrail-ops #1 7790102240; issue #1570 part A),
// under role levyrail_app. Every case makes its own two tenants (A, B), each with its own site,
// agent, user and session.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ConnectorAccountInvalid,
  type ConnectorProvider,
  type Db,
  connectConnectorAccount,
  connectorAccountFor,
  connectorSecretFor,
  listConnectorAccounts,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = (k: number) => `app${String(k).padStart(14, "0")}`;
const GUILD = (k: number) => `1${String(k).padStart(17, "0")}`;
const TENANT = (k: number) => `0000000${k}-0000-4000-8000-000000000000`;

describePg(
  "connector set B: HubSpot, Airtable, Mailchimp, Discord, Teams (0137, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    let n = 0;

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
        await delegatedTenant(pgx, `SbA${k}`, 1_000_000n),
        await delegatedTenant(pgx, `SbB${k}`, 1_000_000n),
      ];
    };
    const sealed = { keyId: "k1", nonce: new Uint8Array(12).fill(7), ciphertext: new Uint8Array(40).fill(7) }; // prettier-ignore
    const connect = (
      t: DelegatedTenant,
      provider: ConnectorProvider,
      o: { host?: string | null; providerAccountId?: string | null; allowedObjectIds?: readonly string[] | null } = {}, // prettier-ignore
    ) =>
      connectConnectorAccount(app, t.org, {
        id: crypto.randomUUID(),
        userId: t.user,
        provider,
        label: "Main",
        host: o.host ?? null,
        sealed,
        ...(o.providerAccountId === undefined ? {} : { providerAccountId: o.providerAccountId }),
        ...(o.allowedObjectIds === undefined ? {} : { allowedObjectIds: o.allowedObjectIds }),
      });
    const mailchimp = { host: "us21.api.mailchimp.com", providerAccountId: "8d3a3db4d97663a9074efcc16", allowedObjectIds: ["a1b2c3d4e5"] }; // prettier-ignore
    /** A Discord or Teams account as the bind function of the next migration will write it. */
    const bind = (t: DelegatedTenant, provider: "discord" | "teams", host: string) => {
      const id = crypto.randomUUID();
      return admin(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Bot', ${host}, ${`connector/${id}`}, ${t.user}::uuid)
          returning id`,
      ).then(() => id);
    };
    const unbind = (id: string, t: DelegatedTenant) =>
    admin(sql`update connector_accounts set revoked_at = now(), revoked_by_user_id = ${t.user}::uuid where id = ${id}::uuid`); // prettier-ignore

    it("each set B field is stored at connect, read back by its own org only, and given to the worker's read", async () => {
      const [a, b] = await pair();
      const h = await connect(a, "hubspot", { providerAccountId: "12345678" });
      const at = await connect(a, "airtable", { allowedObjectIds: [BASE(1), BASE(2)] });
      const mc = await connect(a, "mailchimp", mailchimp);
      await connect(b, "airtable", { allowedObjectIds: [BASE(3)] });
      expect([h.providerAccountId, h.allowedObjectIds, h.host]).toEqual(["12345678", null, null]);
      expect([at.providerAccountId, at.allowedObjectIds]).toEqual([null, [BASE(1), BASE(2)]]);
      expect([mc.host, mc.providerAccountId, mc.allowedObjectIds]).toEqual([mailchimp.host, mailchimp.providerAccountId, mailchimp.allowedObjectIds]); // prettier-ignore
      const read = (t: DelegatedTenant, p: ConnectorProvider) =>
        withOrg(app, t.org, (tx) => connectorSecretFor(tx, p));
      expect((await read(a, "airtable"))?.allowedObjectIds).toEqual([BASE(1), BASE(2)]);
      expect((await read(b, "airtable"))?.allowedObjectIds).toEqual([BASE(3)]);
      expect((await read(a, "mailchimp"))?.providerAccountId).toBe(mailchimp.providerAccountId);
      expect((await read(a, "hubspot"))?.providerAccountId).toBe("12345678");
      expect(await read(b, "hubspot")).toBeNull();
      expect((await withOrg(app, a.org, (tx) => connectorAccountFor(tx, a.org, "airtable")))?.allowedObjectIds).toEqual([BASE(1), BASE(2)]); // prettier-ignore
      // B never sees A's list, not even by naming A's org.
      expect(await withOrg(app, b.org, (tx) => listConnectorAccounts(tx, a.org))).toEqual([]);
      expect(await withOrg(app, b.org, (tx) => connectorAccountFor(tx, a.org, "airtable"))).toBeNull(); // prettier-ignore
    });

    it("every field check refuses a value of the wrong form or the wrong provider, and nothing is stored", async () => {
      const [a] = await pair();
      const before = await admin<{ n: number }>(
        sql`select count(*)::int as n from connector_accounts`,
      );
      const refused: [ConnectorProvider, Parameters<typeof connect>[2]][] = [
        ["hubspot", {}],
        ["hubspot", { providerAccountId: "12a" }],
        ["hubspot", { providerAccountId: "1".repeat(21) }],
        ["hubspot", { providerAccountId: "1", allowedObjectIds: [BASE(1)] }],
        ["hubspot", { providerAccountId: "1", host: "us1.api.mailchimp.com" }],
        ["airtable", {}],
        ["airtable", { allowedObjectIds: [] }],
        ["airtable", { allowedObjectIds: Array.from({ length: 51 }, (_, i) => BASE(i)) }],
        ["airtable", { allowedObjectIds: [BASE(1), BASE(1)] }],
        ["airtable", { allowedObjectIds: ["app123"] }],
        ["airtable", { allowedObjectIds: [`${BASE(1)}x`] }],
        ["airtable", { allowedObjectIds: [BASE(1)], providerAccountId: "1" }],
        ["mailchimp", { ...mailchimp, host: null }],
        ["mailchimp", { ...mailchimp, host: "us21.api.mailchimp.com.evil.test" }],
        ["mailchimp", { ...mailchimp, host: "us21xapixmailchimpxcom" }],
        ["mailchimp", { ...mailchimp, host: "https://us21.api.mailchimp.com" }],
        ["mailchimp", { ...mailchimp, providerAccountId: null }],
        ["mailchimp", { ...mailchimp, providerAccountId: "ABC" }],
        ["mailchimp", { ...mailchimp, allowedObjectIds: null }],
        ["mailchimp", { ...mailchimp, allowedObjectIds: Array.from({ length: 21 }, (_, i) => `a${i}`) }], // prettier-ignore
        ["mailchimp", { ...mailchimp, allowedObjectIds: ["UPPER"] }],
        ["stripe", { providerAccountId: "1" }],
        ["stripe", { allowedObjectIds: [BASE(1)] }],
        ["notion", { host: "us1.api.mailchimp.com" }],
      ];
      for (const [p, o] of refused)
      await expect(connect(a, p, o), `${p} ${JSON.stringify(o)}`).rejects.toBeInstanceOf(ConnectorAccountInvalid); // prettier-ignore
      // a null element, which the TypeScript form cannot send
      await expectDbError(
        withOrg(
          app,
          a.org,
          (tx) =>
        tx.execute(sql`select connect_connector_account(gen_random_uuid(), ${a.user}::uuid, 'airtable', 'x', null, 'k1', '\\x000000000000000000000000'::bytea, ${Buffer.alloc(40)}::bytea, null, null, array[${BASE(1)}, null]::text[])`), // prettier-ignore
        ),
        /connector_accounts_allowed_object_ids/,
      );
      expect(await admin<{ n: number }>(sql`select count(*)::int as n from connector_accounts`)).toEqual(before); // prettier-ignore
      // the bounds themselves are accepted
      await connect(a, "airtable", {
        allowedObjectIds: Array.from({ length: 50 }, (_, i) => BASE(i)),
      });
      await connect(a, "hubspot", { providerAccountId: "1".repeat(20) });
    });

    it("the old providers' rows stay valid, and the 8-argument connect of 0084 still works", async () => {
      const [a, b] = await pair();
      const s = await connect(a, "stripe");
      expect([s.providerAccountId, s.allowedObjectIds]).toEqual([null, null]);
      await withOrg(
        app,
        b.org,
        (tx) =>
      tx.execute(sql`select connect_connector_account(gen_random_uuid(), ${b.user}::uuid, 'notion', 'n', null, 'k1', ${Buffer.alloc(12)}::bytea, ${Buffer.alloc(40)}::bytea)`), // prettier-ignore
      );
      expect((await withOrg(app, b.org, (tx) => connectorAccountFor(tx, b.org, "notion")))?.provider).toBe("notion"); // prettier-ignore
    });

    it("revoke then connect gives a new row and keeps the old one with its list", async () => {
      const [a] = await pair();
      const first = await connect(a, "airtable", { allowedObjectIds: [BASE(1)] });
      await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: first.id });
      const second = await connect(a, "airtable", { allowedObjectIds: [BASE(2)] });
      const rows = await withOrg(app, a.org, (tx) => listConnectorAccounts(tx, a.org));
      expect(rows.map((r) => [r.id, r.allowedObjectIds, r.revokedAt === null])).toEqual([
        [second.id, [BASE(2)], true],
        [first.id, [BASE(1)], false],
      ]);
      // one live account per org and provider still holds for set B providers
      await expect(connect(a, "airtable", { allowedObjectIds: [BASE(3)] })).rejects.toThrow();
    });

    it("Discord and Teams hold no secret: the connect function refuses them", async () => {
      const [a] = await pair();
      for (const [p, host] of [
        ["discord", GUILD(1)],
        ["teams", TENANT(1)],
      ] as const)
        await expect(connect(a, p, { host })).rejects.toBeInstanceOf(ConnectorAccountInvalid);
      expect(await admin(sql`select 1 from connector_accounts where org_id = ${a.org}::uuid`)).toEqual([]); // prettier-ignore
    });

    it("a guild or tenant id of the right form only; an org binds several; a guild one org at a time", async () => {
      const [a, b] = await pair();
      for (const [p, host] of [
        ["discord", "123"],
        ["discord", `${GUILD(1)}x`],
        ["discord", null],
        ["teams", TENANT(1).toUpperCase().replace("0000000", "ABCDEF0")],
        ["teams", "not-a-guid"],
        ["teams", null],
      ] as const)
        await expectDbError(bind(a, p, host as string), /connector_accounts_host/);
      const g1 = await bind(a, "discord", GUILD(11));
      await bind(a, "discord", GUILD(12));
      await bind(a, "teams", TENANT(1));
      await bind(a, "teams", TENANT(2));
      // the same guild twice in one org, or in another org while it is bound: refused
      await expectDbError(
        bind(a, "discord", GUILD(11)),
        /connector_accounts_(live_site|discord_guild)_unique/,
      );
      await expectDbError(bind(b, "discord", GUILD(11)), /connector_accounts_discord_guild_unique/);
      // a tenant id is not global: each org has its own teams (ADR-030, the team rows of the next migration)
      await bind(b, "teams", TENANT(1));
      // once A unbinds it, B may bind the guild
      await unbind(g1, a);
      await bind(b, "discord", GUILD(11));
      // each org reads its own guild by its id, and an unnamed guild reads nothing
      const forHost = (t: DelegatedTenant, p: ConnectorProvider, host: string | null) =>
        withOrg(app, t.org, (tx) => connectorAccountFor(tx, t.org, p, host));
      expect((await forHost(a, "discord", GUILD(12)))?.host).toBe(GUILD(12));
      expect(await forHost(a, "discord", GUILD(11))).toBeNull();
      expect((await forHost(b, "discord", GUILD(11)))?.host).toBe(GUILD(11));
      expect(await forHost(a, "discord", null)).toBeNull();
      expect(await forHost(b, "discord", GUILD(12))).toBeNull();
    });

    it("erasure leaves nothing of the customer's in a set B account, in its provider's shape; the other tenant is untouched", async () => {
      const [a, b] = await pair();
      await connect(a, "hubspot", { providerAccountId: "12345678" });
      await connect(a, "airtable", { allowedObjectIds: [BASE(1), BASE(2)] });
      await connect(a, "mailchimp", mailchimp);
      await bind(a, "discord", GUILD(1));
      await bind(a, "teams", TENANT(1));
      const bh = await connect(b, "hubspot", { providerAccountId: "12345678" });
      const bd = await bind(b, "discord", GUILD(2));
      const [p] = await admin<{ person: string }>(
        sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`sb${n}@example.com`}) returning id)
            insert into users (id, org_id, display_name, person_id)
            select gen_random_uuid(), ${a.org}::uuid, 'Owner', p.id from p
            returning person_id as person`,
      );
      if (p === undefined) throw new Error("no person");
      await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
      await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [p.person]); // prettier-ignore
      const rows = (o: string) =>
        admin<Record<string, unknown>>(
          sql`select provider, label, host, provider_account_id as acct, allowed_object_ids as ids, revoked_at is not null as revoked
                from connector_accounts where org_id = ${o}::uuid order by provider`,
        );
      expect(await rows(a.org)).toEqual([
        { provider: "airtable", label: "erased", host: null, acct: null, ids: ["app00000000000000"], revoked: true }, // prettier-ignore
        { provider: "discord", label: "erased", host: "00000000000000000", acct: null, ids: null, revoked: true }, // prettier-ignore
        { provider: "hubspot", label: "erased", host: null, acct: "0", ids: null, revoked: true },
        { provider: "mailchimp", label: "erased", host: "zz0.api.mailchimp.com", acct: "0", ids: ["0"], revoked: true }, // prettier-ignore
        { provider: "teams", label: "erased", host: "00000000-0000-0000-0000-000000000000", acct: null, ids: null, revoked: true }, // prettier-ignore
      ]);
      expect(await rows(b.org)).toEqual([
        {
          provider: "discord",
          label: "Bot",
          host: GUILD(2),
          acct: null,
          ids: null,
          revoked: false,
        },
        {
          provider: "hubspot",
          label: "Main",
          host: null,
          acct: "12345678",
          ids: null,
          revoked: false,
        },
      ]);
      expect(bh.providerAccountId).toBe("12345678");
      expect(bd).toBeTruthy();
      // outside an erasure the two fields never change, even on the revoke
      await expectDbError(
        admin(sql`update connector_accounts set provider_account_id = '1' where org_id = ${b.org}::uuid and provider = 'hubspot'`), // prettier-ignore
        /the only change is the revoke/,
      );
    });

    it("connector_ids_ok: count, no null, distinct, each element's form, one dimension", async () => {
      const ok = async (ids: string) =>
      (await admin<{ r: boolean }>(sql.raw(`select connector_ids_ok(${ids}, '^[a-z]{1,3}$', 2) as r`)))[0]?.r; // prettier-ignore
      expect(await ok("array['a']")).toBe(true);
      expect(await ok("array['a','b']")).toBe(true);
      for (const bad of [
        "null::text[]",
        "array[]::text[]",
        "array['a','b','c']",
        "array['a','a']",
        "array['a',null]",
        "array['A']",
        "array['abcd']",
        "array[array['a'],array['b']]",
      ])
        // prettier-ignore
        expect([bad, await ok(bad)]).toEqual([bad, false]);
    });

    it("privileges and the evidence key: the helper is nobody's; the evidence key knows the new providers", async () => {
      expect(
        await admin(sql`select r.rolname from pg_proc p join pg_roles r on has_function_privilege(r.oid, p.oid, 'execute')
                       where p.proname = 'connector_ids_ok' and r.rolname like 'levyrail%'`),
      ).toEqual([]);
      const [def] = await admin<{ d: string }>(
        sql`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'connector_evidence_keys_provider_known'`,
      );
      for (const p of ["hubspot", "airtable", "mailchimp", "discord", "teams"])
        expect(def?.d).toContain(`'${p}'`);
    });
  },
);

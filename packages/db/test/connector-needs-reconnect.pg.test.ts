// REAL POSTGRES: migration 0086 (ADR-011b §2.3, §2.5; issue #953 item 3, second half: a Search
// Console account whose grant Google refused is marked needs_reconnect, with its event) under role
// levyrail_app. Every case makes its own two tenants (A, B), each with its own signed-in user and
// session, and two sites each.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConnectorReconnectReason,
  type Db,
  type OauthConnectOutcome,
  connectConnectorAccount,
  connectorAccountEvents,
  connectorAccountFor,
  connectorSecretFor,
  listConnectorAccounts,
  markConnectorNeedsReconnect,
  oauthBeginConnect,
  oauthCompleteConnect,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const SITE_1 = "sc-domain:example.com";
const SITE_2 = "https://www.example.com/blog/";

interface Signed extends DelegatedTenant {
  owner: string;
  person: string;
  session: string;
}

describePg("needs_reconnect on a Search Console account (0086, real Postgres)", () => {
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
  const signed = async (name: string): Promise<Signed> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const [u] = await admin<{ id: string; person: string }>(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name.toLowerCase()}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, ${`${name} owner`}, p.id from p
          returning id, person_id as person`,
    );
    if (u === undefined) throw new Error("no user");
    const [s] = await admin<{ id: string }>(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), ${t.org}::uuid, ${u.id}::uuid, ${u.person}::uuid, ${fresh()}, ${fresh()},
                 x.at, x.at + interval '1 hour' from (select clock_timestamp() as at) x
          returning id`,
    );
    if (s === undefined) throw new Error("no session");
    return { ...t, owner: u.id, person: u.person, session: s.id };
  };
  const pair = async (): Promise<[Signed, Signed]> => {
    const k = String(++n);
    return [await signed(`ScA${k}`), await signed(`ScB${k}`)];
  };
  const sealed = (fill: number) => ({
    keyId: "k1",
    nonce: new Uint8Array(12).fill(fill),
    ciphertext: new Uint8Array(40).fill(fill),
  });
  const begin = async (
    t: Signed,
    host: string | null,
    provider: "google" | "notion" = "google",
  ) => {
    const stateHash = fresh();
    const outcome = await oauthBeginConnect(app, t.org, {
      userId: t.owner,
      sessionId: t.session,
      provider,
      stateHash,
      host,
      ttlSeconds: 600,
    });
    return { stateHash, outcome };
  };
  /** Runs a whole Google connect of one site and returns the outcome and the account's id. */
  const connect = async (
    t: Signed,
    host: string,
    fill = 7,
  ): Promise<{ outcome: OauthConnectOutcome; id: string }> => {
    const f = await begin(t, host);
    expect(f.outcome).toBe("begun");
    const id = crypto.randomUUID();
    const outcome = await oauthCompleteConnect(app, {
      stateHash: f.stateHash,
      provider: "google",
      accountId: id,
      orgId: t.org,
      label: host,
      host,
      sealed: sealed(fill),
    });
    return { outcome, id };
  };
  const account = (t: Signed, host: string | null) =>
    withOrg(app, t.org, (tx) => connectorAccountFor(tx, t.org, "search_console", host));
  const secret = (t: Signed, host: string | null) =>
    withOrg(app, t.org, (tx) => connectorSecretFor(tx, "search_console", host));
  const mark = (org: string, accountId: string, reason = "invalid_grant") =>
    markConnectorNeedsReconnect(app, org, accountId, reason as ConnectorReconnectReason);
  const events = (t: Signed) =>
    withOrg(app, t.org, (tx) => tx.select().from(connectorAccountEvents));
  const allEvents = async () =>
    Number((await admin<{ n: string }>(sql`select count(*)::text as n from connector_account_events`))[0]?.n); // prettier-ignore
  const markedAt = async (id: string): Promise<Date | null> => {
    const [r] = await admin<{ at: string | Date | null }>(
      sql`select needs_reconnect_at as at from connector_accounts where id = ${id}::uuid`,
    );
    return r?.at == null ? null : new Date(r.at);
  };

  it("a mark sets the account once, writes one event in the same transaction, and ends its reads; only that account", async () => {
    const [a, b] = await pair();
    const a1 = await connect(a, SITE_1, 1);
    const a2 = await connect(a, SITE_2, 2);
    const b1 = await connect(b, SITE_1, 3);
    expect((await account(a, SITE_1))?.needsReconnectAt).toBeNull();
    expect(await mark(a.org, a1.id)).toBe("marked");

    const at = (await account(a, SITE_1))?.needsReconnectAt;
    expect(at).toBeInstanceOf(Date);
    expect(await events(a)).toEqual([
      {
        id: expect.any(String) as string,
        orgId: a.org,
        accountId: a1.id,
        kind: "connector.needs_reconnect",
        reason: "invalid_grant",
        occurredAt: at,
      },
    ]);
    // The marked account is not read again; the org's other site and the other tenant still are.
    expect(await secret(a, SITE_1)).toBeNull();
    expect((await secret(a, SITE_2))?.accountId).toBe(a2.id);
    expect((await secret(b, SITE_1))?.accountId).toBe(b1.id);
    expect((await account(a, SITE_2))?.needsReconnectAt).toBeNull();
    expect((await account(b, SITE_1))?.needsReconnectAt).toBeNull();
    // B reads none of A's events, not even by naming A's org.
    expect(await events(b)).toEqual([]);
    expect(
      await withOrg(app, b.org, (tx) =>
        queryRows(tx, sql`select 1 from connector_account_events where org_id = ${a.org}::uuid`),
      ),
    ).toEqual([]);

    // Again: nothing changes, no second event.
    expect(await mark(a.org, a1.id)).toBe("already_marked");
    expect((await account(a, SITE_1))?.needsReconnectAt).toEqual(at);
    expect(await events(a)).toHaveLength(1);
    // Eight marks at once of another account: one event.
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => mark(a.org, a2.id)));
    expect(outcomes.filter((o) => o === "marked")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "already_marked")).toHaveLength(7);
    expect(await events(a)).toHaveLength(2);
    expect(await events(b)).toEqual([]);
    const listed = await withOrg(app, a.org, (tx) => listConnectorAccounts(tx, a.org));
    expect(listed.every((x) => x.needsReconnectAt instanceof Date)).toBe(true);
  });

  it("a mark is refused, and changes nothing, for another org's account, another provider, a revoked account or an unknown reason", async () => {
    const [a, b] = await pair();
    const a1 = await connect(a, SITE_1);
    const b1 = await connect(b, SITE_1);
    const gone = await connect(a, SITE_2);
    await revokeConnectorAccount(app, a.org, { userId: a.owner, accountId: gone.id });
    const stripe = await connectConnectorAccount(app, a.org, {
      id: crypto.randomUUID(),
      userId: a.owner,
      provider: "stripe",
      label: "Main",
      host: null,
      sealed: sealed(5),
    });
    const before = await allEvents();
    // The worker's org is B, the account is A's (and the other way round).
    expect(await mark(b.org, a1.id)).toBe("refused");
    expect(await mark(a.org, b1.id)).toBe("refused");
    expect(await mark(a.org, crypto.randomUUID())).toBe("refused");
    expect(await mark(a.org, stripe.id)).toBe("refused");
    expect(await mark(a.org, gone.id)).toBe("refused");
    for (const reason of ["", "revoked", "INVALID_GRANT", "invalid_grant "])
      expect(await mark(a.org, a1.id, reason)).toBe("refused");
    // No org in the session: refused.
    expect(
      await queryRows(
        app,
        sql`select mark_connector_needs_reconnect(${a1.id}::uuid, 'invalid_grant') as o`,
      ),
    ).toEqual([{ o: "refused" }]);
    // Nor does the row itself take a mark once it is revoked, whoever writes.
    await expectDbError(
      admin(
        sql`update connector_accounts set needs_reconnect_at = now() where id = ${gone.id}::uuid`,
      ),
      /the only change is the revoke/,
    );
    expect(await allEvents()).toBe(before);
    for (const id of [a1.id, b1.id, stripe.id, gone.id]) expect(await markedAt(id)).toBeNull();
    expect((await secret(a, SITE_1))?.accountId).toBe(a1.id);
    expect((await secret(b, SITE_1))?.accountId).toBe(b1.id);
  });

  it("the mark is the function's only: the row accepts no other way, never unmarks, and a marked account is revoked and connected anew", async () => {
    const [a] = await pair();
    const a1 = await connect(a, SITE_1);
    const stripe = await connectConnectorAccount(app, a.org, {
      id: crypto.randomUUID(),
      userId: a.owner,
      provider: "stripe",
      label: "Main",
      host: null,
      sealed: sealed(5),
    });
    const set = (id: string, extra = sql``) =>
      admin(sql`update connector_accounts set needs_reconnect_at = now() - interval '1 day' ${extra} where id = ${id}::uuid`); // prettier-ignore
    // Not with another change, not for another provider, not as the tenant.
    await expectDbError(set(a1.id, sql`, label = 'x'`), /the only change is the revoke/);
    await expectDbError(set(stripe.id), /the only change is the revoke|connector_accounts_needs_reconnect/); // prettier-ignore
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        tx.execute(
          sql`update connector_accounts set needs_reconnect_at = now() where id = ${a1.id}::uuid`,
        ),
      ),
      /permission denied/,
    );
    // A direct mark takes the database clock, not the caller's time.
    await set(a1.id);
    const at = await markedAt(a1.id);
    expect(Math.abs((at?.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    // Never unmarked, never moved.
    await expectDbError(
      admin(sql`update connector_accounts set needs_reconnect_at = null where id = ${a1.id}::uuid`),
      /the only change is the revoke/,
    );
    await expectDbError(set(a1.id), /the only change is the revoke/);
    // The table's own rule, whoever inserts.
    await expectDbError(
      admin(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, needs_reconnect_at)
            select x.id, ${a.org}::uuid, 'notion', 'n', null, 'connector/' || x.id::text, ${a.owner}::uuid, now()
              from (select gen_random_uuid() as id) x`,
      ),
      /connector_accounts_needs_reconnect/,
    );

    // The person revokes the marked account and connects the site again: a new, readable row.
    const revoked = await revokeConnectorAccount(app, a.org, { userId: a.owner, accountId: a1.id });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
    expect(revoked.needsReconnectAt).toEqual(at);
    const again = await connect(a, SITE_1, 9);
    expect(again.outcome).toBe("connected");
    expect((await account(a, SITE_1))?.needsReconnectAt).toBeNull();
    expect((await secret(a, SITE_1))?.accountId).toBe(again.id);
  });

  it("events are append-only, written by the function alone, and never cross tenants", async () => {
    const [a, b] = await pair();
    const a1 = await connect(a, SITE_1);
    const b1 = await connect(b, SITE_1);
    expect(await mark(a.org, a1.id)).toBe("marked");
    await expectDbError(admin(sql`update connector_account_events set reason = 'invalid_grant'`), /append-only/); // prettier-ignore
    await expectDbError(admin(sql`delete from connector_account_events`), /append-only/);
    await expectDbError(admin(sql`truncate connector_account_events`), /append-only/);
    const insert = (db: Db, org: string, accountId: string, kind: string, reason: string) =>
      db.execute(
        sql`insert into connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
            values (gen_random_uuid(), ${org}::uuid, ${accountId}::uuid, ${kind}, ${reason}, now())`,
      );
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        insert(tx, a.org, a1.id, "connector.needs_reconnect", "invalid_grant"),
      ),
      /permission denied/,
    );
    // Even the owner cannot write an event of B about A's account, or an unknown kind or reason.
    await expectDbError(insert(pgx.admin, b.org, a1.id, "connector.needs_reconnect", "invalid_grant"), /cross|same org|org/i); // prettier-ignore
    await expectDbError(insert(pgx.admin, b.org, b1.id, "connector.connected", "invalid_grant"), /connector_account_events_kind_known/); // prettier-ignore
    await expectDbError(insert(pgx.admin, b.org, b1.id, "connector.needs_reconnect", "because"), /connector_account_events_reason_known/); // prettier-ignore
    expect(await events(a)).toHaveLength(1);
    expect(await events(b)).toEqual([]);
  });

  it("the erasure of an account closes a marked account and keeps its events; the other tenant is untouched", async () => {
    const [a, b] = await pair();
    const a1 = await connect(a, SITE_1);
    const b1 = await connect(b, SITE_1);
    expect(await mark(a.org, a1.id)).toBe("marked");
    expect(await mark(b.org, b1.id)).toBe("marked");
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
    await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [a.person]); // prettier-ignore
    expect(
      await admin(
        sql`select host, label, revoked_at is not null as revoked, needs_reconnect_at is not null as marked
              from connector_accounts where id = ${a1.id}::uuid`,
      ),
    ).toEqual([{ host: `sc-domain:erased-${a1.id}.invalid`, label: "erased", revoked: true, marked: true }]); // prettier-ignore
    expect(
      await admin(sql`select org_id, account_id, reason from connector_account_events order by org_id = ${a.org}::uuid desc`), // prettier-ignore
    ).toEqual(
      expect.arrayContaining([
        { org_id: a.org, account_id: a1.id, reason: "invalid_grant" },
        { org_id: b.org, account_id: b1.id, reason: "invalid_grant" },
      ]),
    );
    expect((await account(b, SITE_1))?.needsReconnectAt).toBeInstanceOf(Date);
  });

  it("a Google flow is completed in READ COMMITTED only (the 50-account count needs a fresh snapshot)", async () => {
    const [a, b] = await pair();
    const f = await begin(a, SITE_1);
    const input = {
      stateHash: f.stateHash,
      provider: "google" as const,
      accountId: crypto.randomUUID(),
      orgId: a.org,
      label: "site",
      host: SITE_1,
      sealed: sealed(7),
    };
    for (const isolationLevel of ["repeatable read", "serializable"] as const)
      await expectDbError(
        app.transaction((tx) => oauthCompleteConnect(tx, input), { isolationLevel }),
        /run it in READ COMMITTED/,
      );
    // Nothing was stored and the flow is still good; the other providers are not concerned.
    expect(await account(a, SITE_1)).toBeNull();
    expect(await app.transaction((tx) => oauthCompleteConnect(tx, input), { isolationLevel: "read committed" })).toBe("connected"); // prettier-ignore
    const notion = fresh();
    await oauthBeginConnect(app, b.org, {
      userId: b.owner,
      sessionId: b.session,
      provider: "notion",
      stateHash: notion,
      host: null,
      ttlSeconds: 600,
    });
    expect(
      await app.transaction(
        (tx) =>
          oauthCompleteConnect(tx, {
            stateHash: notion,
            provider: "notion",
            accountId: crypto.randomUUID(),
            orgId: b.org,
            label: "Notion",
            host: null,
            sealed: sealed(7),
          }),
        { isolationLevel: "repeatable read" },
      ),
    ).toBe("connected");
  });

  it("privileges: the tenant role executes the mark and reads the events; nothing else", async () => {
    const granted = await admin<{ f: string; r: string }>(
      sql`select p.oid::regprocedure::text as f, r.rolname as r from pg_proc p
            join pg_roles r on has_function_privilege(r.oid, p.oid, 'execute')
           where p.proname = 'mark_connector_needs_reconnect' and r.rolname like 'levyrail%' order by 1, 2`,
    );
    expect(granted).toEqual([
      { f: "mark_connector_needs_reconnect(uuid,text)", r: "levyrail_app" },
      { f: "mark_connector_needs_reconnect(uuid,text)", r: "levyrail_worker" },
    ]);
    const table = await admin<{ r: string; p: string }>(
      sql`select grantee as r, privilege_type as p from information_schema.role_table_grants
           where table_name = 'connector_account_events' and grantee like 'levyrail%' order by 1, 2`,
    );
    expect(table).toEqual([{ r: "levyrail_app", p: "SELECT" }]);
  });
});

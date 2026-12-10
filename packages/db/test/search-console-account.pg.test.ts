// REAL POSTGRES: migration 0085 (ADR-011b §2.1, §2.1a, §2.5; issue #953 item 3, first half: the
// Search Console account, one per site) under role levyrail_app. Every case makes its own two
// tenants (A, B), each with its own signed-in user and session, and two sites each.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ConnectorAccountInvalid,
  type Db,
  type OauthConnectOutcome,
  connectConnectorAccount,
  connectorAccountFor,
  connectorSecretFor,
  listConnectorAccounts,
  oauthBeginConnect,
  oauthCompleteConnect,
  oauthFindConnect,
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

describePg("the Search Console account, one per site (0085, real Postgres)", () => {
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
  /** Fills an org with live search_console accounts, as the storing statement would. */
  const fill = (t: Signed, count: number, tag: string) =>
    admin(
      sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          select x.id, ${t.org}::uuid, 'search_console', 'site', 'sc-domain:' || ${tag} || g.i::text || '.example',
                 'connector/' || x.id::text, ${t.owner}::uuid
            from generate_series(1, ${count}::int) as g(i), lateral (select gen_random_uuid() as id, g.i) x`,
    );

  it("a Google flow stores a search_console account of its site; an org has one per site, each tenant its own", async () => {
    const [a, b] = await pair();
    const f = await begin(a, SITE_1);
    expect(await oauthFindConnect(app, f.stateHash, "google")).toEqual({ orgId: a.org, host: SITE_1 }); // prettier-ignore
    expect(await oauthFindConnect(app, f.stateHash, "notion")).toBeNull();
    const a1 = await connect(a, SITE_1, 1);
    const a2 = await connect(a, SITE_2, 2);
    const b1 = await connect(b, SITE_1, 3);
    expect([a1.outcome, a2.outcome, b1.outcome]).toEqual(["connected", "connected", "connected"]);
    expect(await account(a, SITE_1)).toMatchObject({
      id: a1.id,
      orgId: a.org,
      provider: "search_console",
      host: SITE_1,
      createdByUserId: a.owner,
      readScopes: null,
    });
    expect((await account(a, SITE_2))?.id).toBe(a2.id);
    expect((await account(b, SITE_1))?.id).toBe(b1.id);
    expect(await account(b, SITE_2)).toBeNull();
    // The read names the site: each secret is its own account's, never another tenant's.
    const byte = async (t: Signed, host: string) => (await secret(t, host))?.sealed.ciphertext[0];
    expect([await byte(a, SITE_1), await byte(a, SITE_2), await byte(b, SITE_1)]).toEqual([1, 2, 3]); // prettier-ignore
    expect((await secret(a, SITE_1))?.accountId).toBe(a1.id);
    expect(await secret(b, SITE_2)).toBeNull();
    expect(await secret(a, "sc-domain:other.example")).toBeNull();
    // Without a site there is no answer, by either read.
    expect(await secret(a, null)).toBeNull();
    expect(await withOrg(app, a.org, (tx) => connectorSecretFor(tx, "search_console"))).toBeNull();
    expect(await account(a, null)).toBeNull();
    expect(
      await withOrg(app, a.org, (tx) =>
        queryRows(tx, sql`select 1 from connector_secret_for('search_console')`),
      ),
    ).toEqual([]);
    const listed = await withOrg(app, a.org, (tx) => listConnectorAccounts(tx, a.org));
    expect(listed.map((x) => x.host).sort()).toEqual([SITE_2, SITE_1].sort());

    // The same site again is connector_exists (the flow is used up); after a revoke it connects.
    expect((await connect(a, SITE_1)).outcome).toBe("connector_exists");
    await revokeConnectorAccount(app, a.org, { userId: a.owner, accountId: a1.id });
    expect(await secret(a, SITE_1)).toBeNull();
    expect((await secret(a, SITE_2))?.accountId).toBe(a2.id);
    const again = await connect(a, SITE_1, 9);
    expect(again.outcome).toBe("connected");
    expect((await secret(a, SITE_1))?.accountId).toBe(again.id);
    // Eight callbacks at once for one site: one account.
    const flows = await Promise.all(Array.from({ length: 8 }, () => begin(b, SITE_2)));
    const outcomes = await Promise.all(
      flows.map((x) =>
        oauthCompleteConnect(app, {
          stateHash: x.stateHash,
          provider: "google",
          accountId: crypto.randomUUID(),
          orgId: b.org,
          label: "site",
          host: SITE_2,
          sealed: sealed(4),
        }),
      ),
    );
    expect(outcomes.filter((o) => o === "connected")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "connector_exists")).toHaveLength(7);
  });

  it("other providers keep one live account per org, and their reads ignore the host", async () => {
    const [a, b] = await pair();
    const stripe = await connectConnectorAccount(app, a.org, {
      id: crypto.randomUUID(),
      userId: a.owner,
      provider: "stripe",
      label: "Main",
      host: null,
      sealed: sealed(5),
    });
    await expect(
      connectConnectorAccount(app, a.org, {
        id: crypto.randomUUID(),
        userId: a.owner,
        provider: "stripe",
        label: "Second",
        host: null,
        sealed: sealed(6),
      }),
    ).rejects.toMatchObject({ name: "ConnectorAccountExists" });
    await expectDbError(
      admin(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
            select x.id, ${a.org}::uuid, 'stripe', 'Second', null, 'connector/' || x.id::text, ${a.owner}::uuid
              from (select gen_random_uuid() as id) x`,
      ),
      /connector_accounts_live_unique/,
    );
    const read = (host: string | null) =>
      withOrg(app, a.org, (tx) => connectorSecretFor(tx, "stripe", host));
    expect((await read(null))?.accountId).toBe(stripe.id);
    expect((await read("anything"))?.accountId).toBe(stripe.id);
    expect(await withOrg(app, b.org, (tx) => connectorSecretFor(tx, "stripe", "anything"))).toBeNull(); // prettier-ignore
    expect((await withOrg(app, a.org, (tx) => connectorAccountFor(tx, a.org, "stripe", "x")))?.id).toBe(stripe.id); // prettier-ignore
  });

  it("the site is bounded by the database, and a search_console account never comes from a pasted key", async () => {
    const [a] = await pair();
    const bad = async (host: string | null) => expectDbError(begin(a, host), /invalid argument/);
    await bad(null);
    await bad("example.com");
    await bad("http://example.com/");
    await bad("https://example.com");
    await bad("https://exa mple.com/");
    await bad("sc-domain:Example.com");
    await bad("sc-domain:");
    await bad("shop-one.myshopify.com");
    await bad(`https://example.com/${"a".repeat(2040)}/`);
    await expectDbError(begin(a, SITE_1, "notion"), /invalid argument/);
    for (const host of [SITE_1, null]) {
      await expect(
        connectConnectorAccount(app, a.org, {
          id: crypto.randomUUID(),
          userId: a.owner,
          provider: "search_console",
          label: "Pasted",
          host,
          sealed: sealed(5),
        }),
      ).rejects.toBeInstanceOf(ConnectorAccountInvalid);
    }
    expect(await withOrg(app, a.org, (tx) => listConnectorAccounts(tx, a.org))).toEqual([]);
    // The table itself: a host is required and bounded for this provider.
    const direct = (host: string | null) =>
      admin(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
            select x.id, ${a.org}::uuid, 'search_console', 'site', ${host}, 'connector/' || x.id::text, ${a.owner}::uuid
              from (select gen_random_uuid() as id) x`,
      );
    await expectDbError(direct(null), /connector_accounts_host/);
    await expectDbError(direct("http://example.com/"), /connector_accounts_host/);
    await expectDbError(direct(`https://example.com/${"a".repeat(2040)}/`), /connector_accounts_host/); // prettier-ignore
    await direct(SITE_1);
    await expectDbError(direct(SITE_1), /connector_accounts_live_site_unique/);
  });

  it("the 51st live account of an org is refused at begin and in the storing statement; another org is not counted", async () => {
    const [a, b] = await pair();
    // A flow begun while there was room, then the org fills up to 50.
    const early = await begin(a, SITE_1);
    const early2 = await begin(a, SITE_2);
    expect([early.outcome, early2.outcome]).toEqual(["begun", "begun"]);
    await fill(a, 49, "full");
    const complete = (stateHash: string, host: string) =>
      oauthCompleteConnect(app, {
        stateHash,
        provider: "google",
        accountId: crypto.randomUUID(),
        orgId: a.org,
        label: "site",
        host,
        sealed: sealed(7),
      });
    // Two callbacks at once with one place left: one account, one refusal.
    const two = await Promise.all([complete(early.stateHash, SITE_1), complete(early2.stateHash, SITE_2)]); // prettier-ignore
    expect([...two].sort()).toEqual(["connected", "connector_limit"]);
    const live = async (t: Signed) =>
      Number(
        (
          await admin<{ n: string }>(
            sql`select count(*)::text as n from connector_accounts
                 where org_id = ${t.org}::uuid and provider = 'search_console' and revoked_at is null`,
          )
        )[0]?.n,
      );
    expect(await live(a)).toBe(50);
    // Full: begin refuses before any redirect, and stores no flow.
    const flowsBefore = (await admin<{ n: string }>(sql`select count(*)::text as n from oauth_flows`))[0]?.n; // prettier-ignore
    expect((await begin(a, "sc-domain:one-more.example")).outcome).toBe("connector_limit");
    expect((await admin<{ n: string }>(sql`select count(*)::text as n from oauth_flows`))[0]?.n).toBe(flowsBefore); // prettier-ignore
    // The limit is Search Console's: another provider still connects in the full org.
    expect((await begin(a, null, "notion")).outcome).toBe("begun");
    // B is not counted with A, and a revoke in A makes room again.
    expect((await connect(b, SITE_1)).outcome).toBe("connected");
    const [one] = await admin<{ id: string }>(
      sql`select id from connector_accounts where org_id = ${a.org}::uuid and revoked_at is null limit 1`,
    );
    await revokeConnectorAccount(app, a.org, { userId: a.owner, accountId: one?.id ?? "" });
    expect((await connect(a, "sc-domain:one-more.example")).outcome).toBe("connected");
    expect(await live(a)).toBe(50);
  });

  it("erasure leaves a search_console account with a host that names nothing, and other tenants untouched", async () => {
    const [a, b] = await pair();
    const a1 = await connect(a, SITE_2);
    const b1 = await connect(b, SITE_2);
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
    await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [a.person]); // prettier-ignore
    const rows = await admin<{ id: string; host: string; label: string; revoked: boolean }>(
      sql`select id, host, label, revoked_at is not null as revoked from connector_accounts
           where id in (${a1.id}::uuid, ${b1.id}::uuid) order by org_id = ${a.org}::uuid desc`,
    );
    expect(rows).toEqual([
      { id: a1.id, host: `sc-domain:erased-${a1.id}.invalid`, label: "erased", revoked: true },
      { id: b1.id, host: SITE_2, label: SITE_2, revoked: false },
    ]);
    expect((await secret(b, SITE_2))?.accountId).toBe(b1.id);
    // A second run changes nothing more.
    await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [a.person]); // prettier-ignore
    expect(await admin(sql`select host from connector_accounts where id = ${a1.id}::uuid`)).toEqual(
      [{ host: `sc-domain:erased-${a1.id}.invalid` }],
    );
  });

  it("privileges: the read by site is the tenant role's; the erased-host helper is nobody's", async () => {
    const granted = await admin<{ f: string; r: string }>(
      sql`select p.oid::regprocedure::text as f, r.rolname as r from pg_proc p
            join pg_roles r on has_function_privilege(r.oid, p.oid, 'execute')
           where p.proname in ('connector_secret_for', 'connector_erased_host')
             and r.rolname like 'levyrail%' order by 1, 2`,
    );
    expect(granted).toEqual([
      { f: "connector_secret_for(text)", r: "levyrail_app" },
      { f: "connector_secret_for(text)", r: "levyrail_worker" },
      { f: "connector_secret_for(text,text)", r: "levyrail_app" },
      { f: "connector_secret_for(text,text)", r: "levyrail_worker" },
    ]);
  });
});

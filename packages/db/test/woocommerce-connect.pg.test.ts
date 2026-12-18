// REAL POSTGRES: migration 0143 (issue #1669 part B; ADR-011c §2 item 1; docs/connectors/woocommerce.md
// §5): the WooCommerce connect flow, start → the store's callback → the person's return, under role
// levyrail_app. Every case makes its own two tenants (A, B), each with its own signed-in owner, and
// store hosts nobody else uses.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, revokeConnectorAccount, withOrg } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

interface Signed extends DelegatedTenant {
  owner: string;
  person: string;
  session: string;
}
type Take = {
  outcome: string;
  host: string | null;
  key_id: string | null;
  nonce: Uint8Array | null;
};

describePg("the WooCommerce connect flow (0143, real Postgres)", () => {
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
  const one = async <T>(db: Db, q: ReturnType<typeof sql>) => (await queryRows<T>(db, q))[0] as T;
  const signed = async (name: string): Promise<Signed> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const u = await one<{ id: string; person: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name.toLowerCase()}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, ${`${name} owner`}, p.id from p
          returning id, person_id as person`,
    );
    const s = await one<{ id: string }>(
      pgx.admin,
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${u.id}::uuid, ${u.person}::uuid, ${fresh()}, ${hash(name)},
                  clock_timestamp(), clock_timestamp() + interval '1 hour')
          returning id`,
    );
    return { ...t, owner: u.id, person: u.person, session: s.id };
  };
  const pair = async (): Promise<[Signed, Signed, string]> => {
    const k = String(++n);
    return [await signed(`WcA${k}`), await signed(`WcB${k}`), `shop-${k}.example.com`];
  };

  const begin = async (t: Signed, host: string, o: { user?: string; ttl?: string } = {}) => {
    const state = fresh();
    const r = await withOrg(app, t.org, (tx) =>
      one<{ r: string }>(
        tx,
        sql`select woocommerce_begin_connect(${o.user ?? t.owner}::uuid, ${t.session}::uuid, ${state}, ${host}, ${o.ttl ?? "10 minutes"}::interval) as r`,
      ),
    );
    return { state, outcome: r.r };
  };
  const find = (state: string) =>
    queryRows<{ org_id: string; host: string; stage: string }>(app, sql`select * from woocommerce_find_connect(${state})`); // prettier-ignore
  const store = async (org: string, state: string, sealedFor = org, fill = 1) =>
    (
      await withOrg(app, org, (tx) =>
        one<{ r: string }>(
          tx,
          sql`select woocommerce_store_pending(${state}, ${sealedFor}::uuid, 'k1', ${bytes(12, fill)}, ${bytes(40, fill)}) as r`,
        ),
      )
    ).r;
  const take = (org: string, state: string) =>
    withOrg(app, org, (tx) => one<Take>(tx, sql`select * from woocommerce_take_pending(${state})`));
  const complete = async (org: string, state: string, id = randomUUID(), sealedFor = org) =>
    (
      await withOrg(app, org, (tx) =>
        one<{ r: string }>(
          tx,
          sql`select woocommerce_complete_connect(${state}, ${id}::uuid, ${sealedFor}::uuid, 'Shop', 'k1', ${bytes(12, 9)}, ${bytes(40, 9)}) as r`,
        ),
      )
    ).r;
  const abort = async (state: string) =>
    (await one<{ r: boolean }>(app, sql`select woocommerce_abort_connect(${state}) as r`)).r;
  const accounts = (org: string) =>
    admin<{ id: string; host: string; created_by_user_id: string; secret: string | null }>(
      sql`select a.id, a.host, a.created_by_user_id, encode(s.nonce, 'hex') as secret
            from connector_accounts a left join connector_secrets s on s.account_id = a.id
           where a.org_id = ${org}::uuid and a.provider = 'woocommerce' and a.revoked_at is null
           order by a.host`,
    );
  const pending = async (state: string) =>
    Number(
      (
        await one<{ c: string }>(
          pgx.admin,
          sql`select count(*)::text as c from connector_pending_secrets p join oauth_flows f on f.id = p.flow_id where f.state_hash = ${state}`,
        )
      ).c,
    );
  const connect = async (t: Signed, host: string) => {
    const f = await begin(t, host);
    expect(await store(t.org, f.state)).toBe("stored");
    expect((await take(t.org, f.state)).outcome).toBe("take");
    return complete(t.org, f.state);
  };

  it("start, callback, return: the key is pending between the two, taken once, and stored as the flow's org's account of the flow's store", async () => {
    const [a, b, host] = await pair();
    const fa = await begin(a, host);
    const fb = await begin(b, host); // another org may hold its own key for the same store
    expect([fa.outcome, fb.outcome]).toEqual(["begun", "begun"]);
    expect(await find(fa.state)).toEqual([{ org_id: a.org, host, stage: "callback" }]);
    expect(await store(a.org, fa.state, a.org, 7)).toBe("stored");
    expect(await pending(fa.state)).toBe(1);
    expect(await find(fa.state)).toEqual([{ org_id: a.org, host, stage: "return" }]);
    // A second callback of the same state stores nothing.
    expect(await store(a.org, fa.state, a.org, 8)).toBe("flow_invalid");

    const t = await take(a.org, fa.state);
    expect(t).toMatchObject({ outcome: "take", host, key_id: "k1" });
    expect(Buffer.from(t.nonce ?? []).toString("hex")).toBe("07".repeat(12));
    expect(await pending(fa.state)).toBe(0);
    expect(await find(fa.state)).toEqual([]);
    expect((await take(a.org, fa.state)).outcome).toBe("flow_invalid");

    const id = randomUUID();
    expect(await complete(a.org, fa.state, id)).toBe("connected");
    expect(await accounts(a.org)).toEqual([{ id, host, created_by_user_id: a.owner, secret: "09".repeat(12) }]); // prettier-ignore
    expect(await complete(a.org, fa.state)).toBe("flow_invalid");
    expect(await accounts(b.org)).toEqual([]);

    // B, the same store, and A's second store: each its own account.
    expect(await store(b.org, fb.state)).toBe("stored");
    expect((await take(b.org, fb.state)).outcome).toBe("take");
    expect(await complete(b.org, fb.state)).toBe("connected");
    expect(await connect(a, `two.${host}`)).toBe("connected");
    expect((await accounts(a.org)).map((r) => r.host)).toEqual([host, `two.${host}`]);
    expect((await accounts(b.org)).map((r) => r.host)).toEqual([host]);
    expect(await admin(sql`select 1 from oauth_flows where state_hash in (${fa.state}, ${fb.state})`)).toEqual([]); // prettier-ignore
  });

  it("start is refused for a person who is not an owner or admin, a session that ended, a locked org and a store the org has; a host not of the store shape is an error", async () => {
    const [a, b, host] = await pair();
    expect(await connect(a, host)).toBe("connected");
    expect((await begin(a, host)).outcome).toBe("connector_exists");
    expect((await begin(b, host)).outcome).toBe("begun");
    await admin(sql`update users set role = 'admin' where id = ${b.owner}::uuid`);
    expect((await begin(b, `x.${host}`)).outcome).toBe("begun");
    await admin(sql`update users set role = 'approver' where id = ${b.owner}::uuid`);
    expect((await begin(b, `y.${host}`)).outcome).toBe("not_allowed");
    await admin(sql`update users set role = 'owner' where id = ${b.owner}::uuid`);
    expect((await begin(b, host, { user: a.owner })).outcome).toBe("not_allowed");
    await admin(sql`select * from set_account_lock(${b.org}::uuid, 'on', 'ops', 'test')`);
    expect((await begin(b, `z.${host}`)).outcome).toBe("not_allowed");
    await admin(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${a.session}::uuid`,
    );
    expect((await begin(a, `z.${host}`)).outcome).toBe("not_allowed");
    const [c] = await pair();
    for (const bad of [
      "127.0.0.1",
      "localhost",
      "Shop.example.com",
      `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(20)}.example.com`,
    ])
      // prettier-ignore
      await expectDbError(begin(c, bad), /oauth_flows_purpose/);
    await expectDbError(begin(c, host, { ttl: "11 minutes" }), /invalid argument/);
  });

  it("the callback: the org it is sealed for and the session's org must be the flow's (the flow stays good); expired, unknown and concurrent callbacks store once at most", async () => {
    const [a, b, host] = await pair();
    const f = await begin(a, host);
    await expectDbError(store(a.org, f.state, b.org), /not (for|in) the org of the flow/);
    await expectDbError(store(b.org, f.state, a.org), /not (for|in) the org of the flow/);
    expect(await pending(f.state)).toBe(0);
    expect(await find(f.state)).toEqual([{ org_id: a.org, host, stage: "callback" }]);
    expect(await store(a.org, fresh())).toBe("flow_invalid");
    const results = await Promise.all([1, 2, 3, 4].map((i) => store(a.org, f.state, a.org, i)));
    expect(results.filter((r) => r === "stored")).toHaveLength(1);
    expect(results.filter((r) => r === "flow_invalid")).toHaveLength(3);
    expect(await pending(f.state)).toBe(1);

    const old = await begin(b, host);
    await admin(sql`update oauth_flows set created_at = created_at - interval '11 minutes', expires_at = expires_at - interval '11 minutes' where state_hash = ${old.state}`); // prettier-ignore
    expect(await find(old.state)).toEqual([]);
    expect(await store(b.org, old.state)).toBe("flow_invalid");

    // A pending key whose flow expired before the person came back is not taken.
    const late = await begin(b, host);
    expect(await store(b.org, late.state)).toBe("stored");
    await admin(sql`update oauth_flows set created_at = created_at - interval '11 minutes', expires_at = expires_at - interval '11 minutes', consumed_at = consumed_at - interval '11 minutes' where state_hash = ${late.state}`); // prettier-ignore
    expect((await take(b.org, late.state)).outcome).toBe("flow_invalid");
    expect(await pending(late.state)).toBe(0);
    expect(await admin(sql`select 1 from oauth_flows where state_hash = ${late.state}`)).toEqual(
      [],
    );
  });

  it("the return: refused when the flow's session ended, the user is no longer an owner or admin, or the org is locked; the key is gone and the flow burnt", async () => {
    const cases: [string, (t: Signed) => Promise<unknown>][] = [
      ["revoked", (t) => admin(sql`update sessions set revoked_at = clock_timestamp() where id = ${t.session}::uuid`)], // prettier-ignore
      ["demoted", (t) => admin(sql`update users set role = 'viewer' where id = ${t.owner}::uuid`)],
      ["locked", (t) => admin(sql`select * from set_account_lock(${t.org}::uuid, 'on', 'ops', 'test')`)], // prettier-ignore
    ];
    for (const [, change] of cases) {
      const [a, b, host] = await pair();
      const f = await begin(a, host);
      expect(await store(a.org, f.state)).toBe("stored");
      await expectDbError(take(b.org, f.state), /not (for|in) the org of the flow/); // another org's session: rolled back
      expect(await pending(f.state)).toBe(1);
      await change(a);
      expect((await take(a.org, f.state)).outcome).toBe("not_allowed");
      expect(await pending(f.state)).toBe(0);
      expect(await admin(sql`select 1 from oauth_flows where state_hash = ${f.state}`)).toEqual([]);
      expect(await complete(a.org, f.state)).toBe("flow_invalid");
      expect(await accounts(a.org)).toEqual([]);
    }
  });

  it("complete: only after a take, for the flow's org, re-checking the person; a store connected meanwhile is connector_exists", async () => {
    const [a, b, host] = await pair();
    const f = await begin(a, host);
    expect(await complete(a.org, f.state)).toBe("flow_invalid"); // before the callback
    expect(await store(a.org, f.state)).toBe("stored");
    expect(await complete(a.org, f.state)).toBe("flow_invalid"); // before the take
    expect((await take(a.org, f.state)).outcome).toBe("take");
    await expectDbError(
      complete(a.org, f.state, randomUUID(), b.org),
      /not (for|in) the org of the flow/,
    );
    await expectDbError(complete(b.org, f.state), /not (for|in) the org of the flow/);
    await expectDbError(
      complete(b.org, f.state, randomUUID(), a.org),
      /not (for|in) the org of the flow/,
    );

    const g = await begin(a, host); // a second flow of the same store, started before the first completes
    expect(await store(a.org, g.state)).toBe("stored");
    expect((await take(a.org, g.state)).outcome).toBe("take");
    expect(await complete(a.org, f.state)).toBe("connected");
    expect(await complete(a.org, g.state)).toBe("connector_exists");
    expect(await accounts(a.org)).toHaveLength(1);

    const h = await begin(b, host);
    expect(await store(b.org, h.state)).toBe("stored");
    expect((await take(b.org, h.state)).outcome).toBe("take");
    await admin(sql`update users set role = 'approver' where id = ${b.owner}::uuid`);
    expect(await complete(b.org, h.state)).toBe("not_allowed");
    expect(await accounts(b.org)).toEqual([]);
    expect(await admin(sql`select 1 from oauth_flows where state_hash = ${h.state}`)).toEqual([]);

    // A take whose flow expired more than a minute ago is not completed.
    const [c] = await pair();
    const k = await begin(c, host);
    expect(await store(c.org, k.state)).toBe("stored");
    expect((await take(c.org, k.state)).outcome).toBe("take");
    const age = (state: string, by: string) => admin(sql`update oauth_flows set created_at = created_at - ${by}::interval, expires_at = expires_at - ${by}::interval, consumed_at = consumed_at - ${by}::interval where state_hash = ${state}`); // prettier-ignore
    await age(k.state, "11 minutes 1 second"); // expired 61 seconds ago
    expect(await complete(c.org, k.state)).toBe("flow_invalid");
    const ok = await begin(c, host);
    expect(await store(c.org, ok.state)).toBe("stored");
    expect((await take(c.org, ok.state)).outcome).toBe("take");
    await age(ok.state, "10 minutes 30 seconds"); // expired 30 seconds ago: still in the grace
    expect(await complete(c.org, ok.state)).toBe("connected");
  });

  it("abort burns the flow and its pending key at any stage; the sweep deletes pending keys older than ten minutes", async () => {
    const [a, b, host] = await pair();
    const f1 = await begin(a, host);
    expect(await abort(f1.state)).toBe(true);
    expect(await abort(f1.state)).toBe(false);
    const f2 = await begin(a, host);
    expect(await store(a.org, f2.state)).toBe("stored");
    expect(await abort(f2.state)).toBe(true);
    expect(await pending(f2.state)).toBe(0);
    expect(await abort(fresh())).toBe(false);

    const old = await begin(a, host);
    const young = await begin(b, host);
    expect(await store(a.org, old.state)).toBe("stored");
    expect(await store(b.org, young.state)).toBe("stored");
    await admin(sql`update connector_pending_secrets p set created_at = p.created_at - interval '10 minutes 1 second' from oauth_flows f where f.id = p.flow_id and f.state_hash = ${old.state}`); // prettier-ignore
    const [counts] = await admin<Record<string, unknown>>(sql`select * from auth_housekeeping()`);
    expect(Object.keys(counts ?? {})).toEqual(["magic_link_tokens", "rate_limit_buckets", "sessions", "auth_events", "oauth_flows", "chat_link_codes", "email_checks"]); // prettier-ignore
    expect([await pending(old.state), await pending(young.state)]).toEqual([0, 1]);
    expect((await take(a.org, old.state)).outcome).toBe("flow_invalid");
    // The purge takes the flow too, so a swept key's flow can never be completed as if taken.
    expect(await admin(sql`select 1 from oauth_flows where state_hash = ${old.state}`)).toEqual([]);
    expect(await complete(a.org, old.state)).toBe("flow_invalid");
    expect((await take(b.org, young.state)).outcome).toBe("take");

    // Every start purges too, whichever org's the stale key is.
    const stale = await begin(b, `s.${host}`);
    expect(await store(b.org, stale.state)).toBe("stored");
    await admin(sql`update connector_pending_secrets p set created_at = p.created_at - interval '10 minutes 1 second' from oauth_flows f where f.id = p.flow_id and f.state_hash = ${stale.state}`); // prettier-ignore
    await begin(a, `t.${host}`);
    expect(await pending(stale.state)).toBe(0);
    expect(await complete(b.org, stale.state)).toBe("flow_invalid");
  });

  it("a revoked store may be connected again; concurrent returns and completes take and store once", async () => {
    const [a, , host] = await pair();
    expect(await connect(a, host)).toBe("connected");
    const [acc] = await accounts(a.org);
    await revokeConnectorAccount(app, a.org, { userId: a.owner, accountId: acc?.id ?? "" });
    const f = await begin(a, host);
    expect(f.outcome).toBe("begun");
    expect(await store(a.org, f.state)).toBe("stored");
    const takes = await Promise.all([1, 2, 3, 4].map(() => take(a.org, f.state)));
    expect(takes.map((t) => t.outcome).sort()).toEqual(["flow_invalid", "flow_invalid", "flow_invalid", "take"]); // prettier-ignore
    const done = await Promise.all([1, 2, 3].map(() => complete(a.org, f.state)));
    expect(done.sort()).toEqual(["connected", "flow_invalid", "flow_invalid"]);
    expect(await accounts(a.org)).toHaveLength(1);
    // The helpers are the functions' own business: the tenant role cannot call them.
    for (const q of [
      sql`select woocommerce_connect_allowed(${a.org}::uuid, ${a.owner}::uuid, ${a.session}::uuid)`,
      sql`select woocommerce_purge_pending()`,
    ])
      // prettier-ignore
      await expectDbError(withOrg(app, a.org, (tx) => tx.execute(q)), /permission denied/);
  });

  it("the tenant role reads no pending key, and a WooCommerce flow is no other flow (nor the reverse)", async () => {
    const [a, , host] = await pair();
    const f = await begin(a, host);
    expect(await store(a.org, f.state)).toBe("stored");
    await expectDbError(withOrg(app, a.org, (tx) => tx.execute(sql`select * from connector_pending_secrets`)), /permission denied/); // prettier-ignore
    await expectDbError(withOrg(app, a.org, (tx) => tx.execute(sql`delete from connector_pending_secrets`)), /permission denied/); // prettier-ignore
    expect(await admin(sql`select relrowsecurity as rls from pg_class where relname = 'connector_pending_secrets'`)).toEqual([{ rls: true }]); // prettier-ignore
    // A pending key is of its flow's org, whoever writes it.
    const [b] = await pair();
    const g = await begin(a, `g.${host}`);
    await expectDbError(admin(sql`insert into connector_pending_secrets (flow_id, org_id, key_id, nonce, ciphertext) select f.id, ${b.org}::uuid, 'k1', ${bytes(12, 1)}, ${bytes(40, 1)} from oauth_flows f where f.state_hash = ${g.state}`), /cross-tenant reference: flow_id/); // prettier-ignore
    expect(await queryRows(app, sql`select * from slack_find_install(${f.state})`)).toEqual([]);
    expect(await queryRows(app, sql`select * from oauth_find_connect(${f.state}, 'shopify')`)).toEqual([]); // prettier-ignore
    const s = fresh();
    await withOrg(app, a.org, (tx) => tx.execute(sql`select slack_begin_install(${a.owner}::uuid, ${a.session}::uuid, ${s}, interval '10 minutes')`)); // prettier-ignore
    expect(await find(s)).toEqual([]);
    expect(await store(a.org, s)).toBe("flow_invalid");
    expect(await abort(s)).toBe(false);
  });
});

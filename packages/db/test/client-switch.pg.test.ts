// REAL POSTGRES: migration 0089 (ADR-005 §12, ADR-005a §8: an agency chooses its client by
// replacing its session). Two accounts (A, B), each made by a real first sign-in as
// levyrail_auth, each with two clients; a second person with a user in A1 only is an owner-role
// fixture (there is no product path for it yet).
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  addClientOrg,
  createMagicLink,
  listSessionClients,
  resolveSession,
  signInWithMagicLink,
  switchSessionClient,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const IP = hash("ip-default");
interface Config {
  maxClients: number;
  budgetCurrency: string;
  budgetLimitMicros: bigint;
  idempotencyKey?: string;
  fingerprint?: string;
}
const CONFIG: Config = { maxClients: 3, budgetCurrency: "USD", budgetLimitMicros: 5_000_000n };
const POLICY_HASH = hash('{"default":"REQUIRE_APPROVAL","rules":[],"schema":"levyrail.policy.v1"}');

interface Session {
  sessionId: string;
  secretHash: string;
}
interface Account {
  email: string;
  person: string;
  /** The account org (parent). */
  account: string;
  /** The first client (the sample workspace) and the second. */
  c1: string;
  c2: string;
  /** A live session bound to c1. */
  s: Session;
}

describePg("the clients of a session: list, switch, add (0089, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 20 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  /** A sign-in of `email` (the first one makes the account): the session and where it landed. */
  const signIn = async (email: string) => {
    const tokenHash = fresh();
    expect(await createMagicLink(auth, { email, tokenHash, ipHmac: IP, ttlSeconds: 900, maxLive: 3 })).toBe(true); // prettier-ignore
    const secretHash = fresh();
    const got = await signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash: secretHash,
      ipHmac: IP,
      sessionTtlSeconds: 8 * 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: CONFIG.budgetLimitMicros,
      budgetCurrency: CONFIG.budgetCurrency,
    });
    if (got === null) throw new Error("no sign-in");
    return { ...got, s: { sessionId: got.sessionId, secretHash } };
  };
  /** A new key each call unless one is given; the fingerprint is the body's (the name). */
  const add = (s: Session, name: string, over: Partial<Config> = {}) =>
    addClientOrg(auth, {
      ...s,
      name,
      ...CONFIG,
      idempotencyKey: crypto.randomUUID(),
      fingerprint: hash(name),
      ...over,
    });
  /** An account with two clients: the sample workspace and `Client 2 …`. */
  const account = async (tag: string): Promise<Account> => {
    const email = `${tag.toLowerCase()}-${String(++n)}@example.com`;
    const first = await signIn(email);
    const [o] = await admin<{ parent: string }>(
      sql`select parent_org_id as parent from organizations where id = ${first.orgId}::uuid`,
    );
    const second = await add(first.s, `Client 2 of ${tag}`);
    if (second.kind !== "added" || o === undefined) throw new Error("no second client");
    return { email, person: first.personId, account: o.parent, c1: first.orgId, c2: second.orgId, s: first.s }; // prettier-ignore
  };
  const pair = async (): Promise<[Account, Account]> => [
    await account("AgA"),
    await account("AgB"),
  ];
  const swap = (s: Session, clientOrgId: string, newSecretHash = fresh()) =>
    switchSessionClient(auth, { ...s, clientOrgId, newSecretHash, ipHmac: hash("ip-switch") });
  const count = async (table: string) =>
    Number((await admin<{ n: string }>(sql`select count(*)::text as n from ${sql.identifier(table)}`))[0]?.n); // prettier-ignore
  const TABLES = ["people", "organizations", "users", "budgets", "policies", "action_agents", "sessions", "auth_events", "idempotency_keys"]; // prettier-ignore
  const everything = () => Promise.all(TABLES.map(count));
  const revoked = async () =>
    Number((await admin<{ n: string }>(sql`select count(*)::text as n from sessions where revoked_at is not null`))[0]?.n); // prettier-ignore
  /** A second person with a user in `org` only, and a live session of it (owner-role fixture). */
  const guest = async (org: string): Promise<Session> => {
    const secretHash = fresh();
    const [r] = await admin<{ id: string }>(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`guest-${String(++n)}@example.com`}) returning id),
               u as (insert into users (id, org_id, display_name, person_id)
                     select gen_random_uuid(), ${org}::uuid, 'Guest', p.id from p returning id, person_id)
          insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), ${org}::uuid, u.id, u.person_id, ${secretHash}, ${IP}, x.at, x.at + interval '1 hour'
            from u, (select clock_timestamp() as at) x
          returning id`,
    );
    if (r === undefined) throw new Error("no guest");
    return { sessionId: r.id, secretHash };
  };
  /** A user of `person` in `org`, written as the owner (provisioning is the only product path). */
  const plantUser = (person: string, org: string) =>
    admin(
      sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${org}::uuid, 'Planted', ${person}::uuid)`,
    );
  /** Runs `during` while another session holds the row lock of `lockSql`. */
  const held = async (lockSql: string, params: unknown[], during: () => Promise<void>) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(lockSql, params);
      await during();
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  /** Whether `p` ended within `ms`. */
  const settled = (p: Promise<unknown> | undefined, ms: number) =>
    Promise.race([
      (p ?? Promise.resolve()).then(() => true),
      new Promise<boolean>((r) => {
        setTimeout(() => {
          r(false);
        }, ms);
      }),
    ]);
  /** A session of the account's person in c1 that ended an hour ago. */
  const expired = async (a: Account): Promise<Session> => {
    const secretHash = fresh();
    const [r] = await admin<{ id: string }>(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), u.org_id, u.id, u.person_id, ${secretHash}, ${IP},
                 clock_timestamp() - interval '3 hours', clock_timestamp() - interval '1 hour'
            from users u where u.org_id = ${a.c1}::uuid and u.person_id = ${a.person}::uuid
          returning id`,
    );
    if (r === undefined) throw new Error("no session");
    return { sessionId: r.id, secretHash };
  };
  const lock = (org: string) =>
    pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'a test lock')", [org]);

  it("a session lists the clients of its own account where its person has a user, and nothing else", async () => {
    const [a, b] = await pair();
    expect(await listSessionClients(app, a.s)).toEqual([
      { orgId: a.c2, name: "Client 2 of AgA", current: false },
      { orgId: a.c1, name: "Sample workspace", current: true },
    ]);
    expect(await listSessionClients(app, b.s)).toEqual([
      { orgId: b.c2, name: "Client 2 of AgB", current: false },
      { orgId: b.c1, name: "Sample workspace", current: true },
    ]);
    // A second person of A1 sees A1 only; A's own list does not grow by it.
    const g = await guest(a.c1);
    expect(await listSessionClients(app, g)).toEqual([
      { orgId: a.c1, name: "Sample workspace", current: true },
    ]);
    // The same name several times is ordered by id.
    const same = [a.c2];
    for (let i = 0; i < 5; i++) {
      const more = await add(a.s, "Client 2 of AgA", { maxClients: 10 });
      if (more.kind !== "added") throw new Error("not added");
      same.push(more.orgId);
    }
    const listed = await listSessionClients(app, a.s);
    if (typeof listed === "string") throw new Error("no list");
    expect(listed.map((c) => c.orgId)).toEqual([...same.sort(), a.c1]);
    // Not a session: a wrong secret, an unknown id, an ended one.
    expect(await listSessionClients(app, { ...a.s, secretHash: fresh() })).toBe("invalid_session");
    expect(await listSessionClients(app, { ...a.s, sessionId: crypto.randomUUID() })).toBe("invalid_session"); // prettier-ignore
    expect(await listSessionClients(app, await expired(a))).toBe("invalid_session");
  });

  it("adding a client makes exactly what sign-up makes for one, in the session's account, and does not switch", async () => {
    const [a, b] = await pair();
    const before = await everything();
    const got = await add(a.s, "Nhà hàng Phở Số 1", { budgetLimitMicros: 7_000_000n });
    if (got.kind !== "added") throw new Error("not added");
    expect(got.name).toBe("Nhà hàng Phở Số 1");
    const after = await everything();
    // One org, user, budget, policy, agent, event and key row; no person, no session.
    expect(after.map((v, i) => v - (before[i] ?? 0))).toEqual([0, 1, 1, 1, 1, 1, 0, 1, 1]);
    const [row] = await admin<Record<string, unknown>>(
      sql`select o.kind, o.parent_org_id as parent, o.name,
                 u.person_id as person, u.display_name = (select x.display_name from users x where x.org_id = ${a.c1}::uuid and x.person_id = u.person_id) as same_name,
                 b.currency, b.limit_micros::text as lim, b.period,
                 p.document_hash as policy, p.created_by_user_id = u.id as by_user,
                 g.name as agent,
                 (select array_agg(e.kind || ':' || (e.user_id = u.id)::text) from auth_events e where e.org_id = o.id) as events
            from organizations o
            join users u on u.org_id = o.id
            join budgets b on b.org_id = o.id
            join policies p on p.org_id = o.id
            join action_agents g on g.org_id = o.id
           where o.id = ${got.orgId}::uuid`,
    );
    expect(row).toEqual({
      kind: "seller",
      parent: a.account,
      name: "Nhà hàng Phở Số 1",
      person: a.person,
      same_name: true,
      currency: "USD",
      lim: "7000000",
      period: "month",
      policy: POLICY_HASH,
      by_user: true,
      agent: "sample-agent",
      events: ["client_added:true"],
    });
    // The session is still the one of the first client; B's account has nothing new.
    expect(await resolveSession(app, a.s.sessionId, a.s.secretHash)).toMatchObject({ orgId: a.c1, active: true }); // prettier-ignore
    const [inB] = await admin<{ n: string }>(
      sql`select count(*)::text as n from organizations where parent_org_id = ${b.account}::uuid`,
    );
    expect(inB?.n).toBe("2");
    // A later sign-in of the person still lands on the first client (the oldest user).
    expect((await signIn(a.email)).orgId).toBe(a.c1);
  });

  it("only the account's holder adds a client: not another owner, not without a holder (ADR-017 §2.5)", async () => {
    const [a, b] = await pair();
    const other = await guest(a.c1);
    const [o] = await admin<{ person: string; role: string }>(
      sql`select u.person_id as person, u.role from sessions s join users u on u.id = s.user_id
           where s.id = ${other.sessionId}::uuid`,
    );
    if (o === undefined) throw new Error("no guest");
    expect(o.role).toBe("owner");
    const refused = { kind: "not_account_holder" };
    const before = await everything();
    expect(await add(other, "Theirs")).toEqual(refused);
    // at the limit too: the limit of an account is not told to a person who may not add to it
    expect(await add(other, "Theirs", { maxClients: 1 })).toEqual(refused);
    expect(await everything()).toEqual(before);

    const key = crypto.randomUUID();
    const third = await add(a.s, "Third", { idempotencyKey: key });
    expect(third.kind).toBe("added");
    const name = (person: string | null) =>
      admin(
        sql`update organizations set holder_person_id = ${person}::uuid where id = ${a.account}::uuid`,
      );
    const more = { maxClients: 10 };
    // no holder: nobody; the other account's holder still adds
    await name(null);
    for (const s of [a.s, other]) expect(await add(s, "Fourth", more)).toEqual(refused);
    expect((await add(b.s, "Third of B")).kind).toBe("added");
    // B's holder named for A gives B's holder's session nothing in A, and nobody of A holds it
    await name(b.person);
    expect(await add(a.s, "Fourth", more)).toEqual(refused);
    // the new holder adds; the old one gets the answer of an earlier key, and no new client
    await admin(sql`select set_account_holder(${a.account}::uuid, ${o.person}::uuid)`);
    expect((await add(other, "Fourth", more)).kind).toBe("added");
    expect(await add(a.s, "Fifth", more)).toEqual(refused);
    expect(await add(a.s, "Third", { idempotencyKey: key })).toEqual({
      ...third,
      kind: "replayed",
    });
  });

  it("the account's limit counts the sample workspace; at the limit nothing is written, and two adds at once cannot both pass", async () => {
    const [a, b] = await pair();
    const before = await everything();
    expect(await add(a.s, "Third", { maxClients: 2 })).toEqual({ kind: "limit_reached" });
    expect(await add(a.s, "Third", { maxClients: 1 })).toEqual({ kind: "limit_reached" });
    expect(await everything()).toEqual(before);
    // One free place, two adds that both wait on the account org's row: one passes. B's account
    // has its own row and its own count, and does not wait.
    const two: Promise<{ kind: string }[]>[] = [];
    await held("select 1 from organizations where id = $1 for update", [a.account], async () => {
      two.push(Promise.all([add(a.s, "Third"), add(a.s, "Fourth")]));
      expect(await settled(two[0], 400)).toBe(false);
      expect((await add(b.s, "Third of B")).kind).toBe("added");
    });
    expect((await two[0])?.map((g) => g.kind).sort()).toEqual(["added", "limit_reached"]);
    const [inA] = await admin<{ n: string }>(
      sql`select count(*)::text as n from organizations where parent_org_id = ${a.account}::uuid and kind = 'seller'`,
    );
    expect(inA?.n).toBe("3");
    expect(await add(a.s, "Fifth")).toEqual({ kind: "limit_reached" });
  });

  it("one Idempotency-Key adds one client: a replay returns it and writes nothing, after a switch and at the limit too; another body is a conflict", async () => {
    const [a, b] = await pair();
    const key = `key ${fresh()}`;
    const keyRows = (k: string) =>
      admin<Record<string, unknown>>(
        sql`select org_id, method, path, state, response_status, response_body, fingerprint,
                   expires_at = created_at + interval '24 hours' as day
              from idempotency_keys where key = ${k} order by org_id`,
      );
    const first = await add(a.s, "Third", { idempotencyKey: key });
    if (first.kind !== "added") throw new Error("not added");
    // The row is the account's, not the session's client's, and holds the id only.
    const row = {
      org_id: a.account,
      method: "POST",
      path: "/v1/clients",
      state: "completed",
      response_status: 201,
      response_body: { id: first.orgId },
      fingerprint: hash("Third"),
      day: true,
    };
    expect(await keyRows(key)).toEqual([row]);

    // The account is at its limit now: the replay is still the first answer, and writes nothing.
    const replayed = { kind: "replayed", orgId: first.orgId, name: "Third" };
    const before = await everything();
    expect(await add(a.s, "Third", { idempotencyKey: key })).toEqual(replayed);
    expect(await add(a.s, "Third", { idempotencyKey: key, maxClients: 1 })).toEqual(replayed);
    // Another body under the key; a new key at the limit is no way round it.
    expect(await add(a.s, "Other", { idempotencyKey: key })).toEqual({ kind: "idempotency_conflict" }); // prettier-ignore
    expect(await add(a.s, "Third")).toEqual({ kind: "limit_reached" });
    // A person of the account with no user in that client learns nothing from the key.
    const stranger = await guest(a.c1);
    const strangers = await everything();
    expect(await add(stranger, "Third", { idempotencyKey: key })).toEqual({ kind: "idempotency_conflict" }); // prettier-ignore
    expect(await everything()).toEqual(strangers);

    // After a switch the session is another one in another client: the same key is a replay.
    const secretHash = fresh();
    const moved = await swap(a.s, a.c2, secretHash);
    if (moved.kind !== "switched") throw new Error("not switched");
    const s2 = { sessionId: moved.sessionId, secretHash };
    const switched = await everything();
    expect(await add(s2, "Third", { idempotencyKey: key })).toEqual(replayed);
    expect(await add(s2, "Other", { idempotencyKey: key })).toEqual({ kind: "idempotency_conflict" }); // prettier-ignore
    expect(await everything()).toEqual(switched);
    // The switch itself made a session and an event; the replays made nothing.
    expect(switched.map((v, i) => v - (strangers[i] ?? 0))).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 0]);
    expect(strangers.map((v, i) => v - (before[i] ?? 0))).toEqual([1, 0, 1, 0, 0, 0, 1, 0, 0]);

    // The key is scoped to the account: B's same key is B's own, and adds B's client.
    const inB = await add(b.s, "Third", { idempotencyKey: key });
    expect(inB.kind).toBe("added");
    expect(await keyRows(key)).toHaveLength(2);
    expect(await add(s2, "Third", { idempotencyKey: key })).toEqual(replayed);

    // Two calls with one key at once wait on the account's row: one adds, the other replays it.
    const twice = `key ${fresh()}`;
    const two: Promise<Awaited<ReturnType<typeof add>>[]>[] = [];
    const more = { idempotencyKey: twice, maxClients: 10 };
    await held("select 1 from organizations where id = $1 for update", [a.account], async () => {
      two.push(Promise.all([add(s2, "Fourth", more), add(s2, "Fourth", more)]));
      expect(await settled(two[0], 400)).toBe(false);
    });
    const both = (await two[0]) ?? [];
    expect(both.map((g) => g.kind).sort()).toEqual(["added", "replayed"]);
    expect(new Set(both.map((g) => ("orgId" in g ? g.orgId : null))).size).toBe(1);

    // A row that is not a finished add of this route is never replayed.
    for (const tamper of [
      sql`update idempotency_keys set path = '/v1/actions' where key = ${twice}`,
      sql`update idempotency_keys set path = '/v1/clients', method = 'PUT' where key = ${twice}`,
      sql`update idempotency_keys set method = 'POST', state = 'in_flight', response_status = null where key = ${twice}`,
      sql`update idempotency_keys set state = 'completed', response_status = 201, response_body = jsonb_build_object('id', ${b.c1}::text) where key = ${twice}`,
      sql`update idempotency_keys set response_body = jsonb_build_object('id', ${a.account}::text) where key = ${twice}`,
      sql`update idempotency_keys set response_body = '{}' where key = ${twice}`,
    ]) {
      await admin(tamper);
      expect(await add(s2, "Fourth", more)).toEqual({ kind: "idempotency_conflict" });
    }

    // An expired row is taken over: the key adds again, and its row is the new one.
    await admin(
      sql`update idempotency_keys set created_at = clock_timestamp() - interval '3 days',
                 expires_at = clock_timestamp() - interval '1 second' where key = ${twice}`,
    );
    const again = await add(s2, "Fifth", more);
    if (again.kind !== "added") throw new Error("not added again");
    expect(await keyRows(twice)).toEqual([
      { ...row, response_body: { id: again.orgId }, fingerprint: hash("Fifth") },
    ]);
  });

  it("a switch revokes the old session and creates the next one in the chosen client, with the old expiry and its event, together", async () => {
    const [a, b] = await pair();
    const old = await resolveSession(app, a.s.sessionId, a.s.secretHash);
    const before = await everything();
    const newSecretHash = fresh();
    const got = await swap(a.s, a.c2, newSecretHash);
    if (got.kind !== "switched") throw new Error("not switched");
    expect(got).toMatchObject({ orgId: a.c2, personId: a.person });
    expect(got.sessionId).not.toBe(a.s.sessionId);
    // Not a renewal: the same absolute end.
    expect(got.expiresAt.getTime()).toBe(old?.expiresAt.getTime());
    // One session and one event more, nothing else.
    expect((await everything()).map((v, i) => v - (before[i] ?? 0))).toEqual([
      0, 0, 0, 0, 0, 0, 1, 1, 0,
    ]);
    // The old cookie is dead at once; the new session is the person's user of the client.
    expect(await resolveSession(app, a.s.sessionId, a.s.secretHash)).toMatchObject({ active: false }); // prettier-ignore
    const now = await resolveSession(app, got.sessionId, newSecretHash);
    expect(now).toMatchObject({ orgId: a.c2, userId: got.userId, personId: a.person, active: true }); // prettier-ignore
    expect(now?.expiresAt.getTime()).toBe(old?.expiresAt.getTime());
    const [row] = await admin<Record<string, unknown>>(
      sql`select s.ip_hmac, s.created_at = o.revoked_at as same_instant,
                 (select u.org_id = s.org_id and u.person_id = s.person_id from users u where u.id = s.user_id) as own_user,
                 (select array_agg(e.kind || ':' || (e.user_id = s.user_id)::text || ':' || (e.occurred_at = s.created_at)::text)
                    from auth_events e where e.org_id = s.org_id and e.kind = 'session_client_switched') as events
            from sessions s, sessions o where s.id = ${got.sessionId}::uuid and o.id = ${a.s.sessionId}::uuid`,
    );
    expect(row).toEqual({
      ip_hmac: hash("ip-switch"),
      same_instant: true,
      own_user: true,
      events: ["session_client_switched:true:true"],
    });
    // The new session lists with the other client current, and switches back; to its own client too.
    const s2 = { sessionId: got.sessionId, secretHash: newSecretHash };
    expect(await listSessionClients(app, s2)).toEqual([
      { orgId: a.c2, name: "Client 2 of AgA", current: true },
      { orgId: a.c1, name: "Sample workspace", current: false },
    ]);
    expect(await listSessionClients(app, a.s)).toBe("invalid_session");
    const again = await swap(s2, a.c2);
    if (again.kind !== "switched") throw new Error("not switched");
    expect(again.orgId).toBe(a.c2);
    expect(again.sessionId).not.toBe(got.sessionId);
    expect(await resolveSession(app, s2.sessionId, s2.secretHash)).toMatchObject({ active: false });
    // B's session is untouched.
    expect(await resolveSession(app, b.s.sessionId, b.s.secretHash)).toMatchObject({ orgId: b.c1, active: true }); // prettier-ignore
  });

  it("a client the session may not choose is one answer, and nothing is written", async () => {
    const [a, b] = await pair();
    const g = await guest(a.c1);
    const before = await everything();
    const gone = await revoked();
    const refused = [
      await swap(a.s, b.c1), // another account's client
      await swap(a.s, b.c2),
      await swap(a.s, a.account), // the account org is not a client
      await swap(a.s, b.account),
      await swap(a.s, crypto.randomUUID()), // unknown
      await swap(g, a.c2), // same account, but the person has no user there
      await swap(g, b.c1),
    ];
    for (const r of refused) expect(r).toEqual({ kind: "not_found" });
    expect(await everything()).toEqual(before);
    // Even a user of the person elsewhere does not open the door: in another account's client,
    // in the account org itself (not a client).
    await plantUser(a.person, b.c1);
    await plantUser(a.person, a.account);
    // ... nor in an org under the account that is not a client org.
    const [odd] = await admin<{ id: string }>(
      sql`insert into organizations (id, kind, parent_org_id, name) values (gen_random_uuid(), 'platform', ${a.account}::uuid, 'Not a client') returning id`,
    );
    await plantUser(a.person, odd?.id ?? "");
    const planted = await everything();
    expect(await swap(a.s, b.c1)).toEqual({ kind: "not_found" });
    expect(await swap(a.s, a.account)).toEqual({ kind: "not_found" });
    expect(await swap(a.s, odd?.id ?? "")).toEqual({ kind: "not_found" });
    expect(await listSessionClients(app, a.s)).toEqual([
      { orgId: a.c2, name: "Client 2 of AgA", current: false },
      { orgId: a.c1, name: "Sample workspace", current: true },
    ]);
    expect(await everything()).toEqual(planted);
    expect(await revoked()).toBe(gone);
    expect(await resolveSession(app, a.s.sessionId, a.s.secretHash)).toMatchObject({ orgId: a.c1, active: true }); // prettier-ignore
    expect(await resolveSession(app, g.sessionId, g.secretHash)).toMatchObject({ orgId: a.c1, active: true }); // prettier-ignore
    // The guest may switch to its own client.
    expect((await swap(g, a.c1)).kind).toBe("switched");
  });

  it("only a live session switches or adds: a wrong secret, an unknown id, an ended or a used-up session is invalid_session", async () => {
    const [a] = await pair();
    const ended = await expired(a);
    const before = await everything();
    for (const s of [
      { ...a.s, secretHash: fresh() },
      { ...a.s, sessionId: crypto.randomUUID() },
      ended,
    ]) {
      expect(await swap(s, a.c2)).toEqual({ kind: "invalid_session" });
      expect(await add(s, "Nobody's")).toEqual({ kind: "invalid_session" });
    }
    expect(await everything()).toEqual(before);
    // Two switches of one session at once: one wins, the other finds it revoked.
    const both = await Promise.all([swap(a.s, a.c2), swap(a.s, a.c1)]);
    expect(both.map((r) => r.kind).sort()).toEqual(["invalid_session", "switched"]);
    expect((await everything())[6]).toBe((before[6] ?? 0) + 1);
    // The revoked session adds nothing and switches nothing.
    expect(await swap(a.s, a.c2)).toEqual({ kind: "invalid_session" });
    expect(await add(a.s, "Late")).toEqual({ kind: "invalid_session" });
  });

  it("a deleted person's session is invalid everywhere", async () => {
    const [a, b] = await pair();
    // The mark alone is enough (the erasure below also ends the sessions).
    const [c] = await pair();
    await admin(sql`update people set deleted_at = clock_timestamp() where id = ${c.person}::uuid`);
    const none = await everything();
    expect(await listSessionClients(app, c.s)).toBe("invalid_session");
    expect(await swap(c.s, c.c2)).toEqual({ kind: "invalid_session" });
    expect(await add(c.s, "After the end")).toEqual({ kind: "invalid_session" });
    expect(await everything()).toEqual(none);
    await lock(a.account);
    await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [a.person]); // prettier-ignore
    expect(await listSessionClients(app, a.s)).toBe("invalid_session");
    expect(await swap(a.s, a.c2)).toEqual({ kind: "invalid_session" });
    expect(await add(a.s, "After the end")).toEqual({ kind: "invalid_session" });
    // The erasure took both clients of A and nothing of B.
    const erased = await admin<{ org_id: string }>(
      sql`select org_id from org_content_erasures where org_id in (${a.c1}::uuid, ${a.c2}::uuid, ${b.c1}::uuid, ${b.c2}::uuid) order by org_id`,
    );
    expect(erased.map((r) => r.org_id)).toEqual([a.c1, a.c2].sort());
    expect(await listSessionClients(app, b.s)).toHaveLength(2);
  });

  it("a lock refuses: on the session's org, on the target or on the account, and nothing is written", async () => {
    const unlock = (org: string) =>
      pgx.adminPool.query("select unlock_account($1::uuid, 'operator one', 'a test unlock')", [
        org,
      ]);
    const [a, b] = await pair();
    const [c] = await pair();
    const used = { idempotencyKey: `key ${fresh()}` };
    expect((await add(c.s, "Third of C", used)).kind).toBe("added");
    // Only the target is locked.
    await lock(a.c2);
    let before = await everything();
    let gone = await revoked();
    expect(await swap(a.s, a.c2)).toEqual({ kind: "locked" });
    expect(await everything()).toEqual(before);
    expect(await revoked()).toBe(gone);
    expect(await listSessionClients(app, a.s)).toHaveLength(2);
    expect((await swap(a.s, a.c1)).kind).toBe("switched"); // its own, unlocked client still works
    // Only the session's org is locked.
    await lock(b.c1);
    before = await everything();
    gone = await revoked();
    expect(await swap(b.s, b.c2)).toEqual({ kind: "locked" });
    expect(await add(b.s, "Third of B")).toEqual({ kind: "locked" });
    expect(await listSessionClients(app, b.s)).toBe("locked");
    expect(await everything()).toEqual(before);
    expect(await revoked()).toBe(gone);
    // Only the account org is locked (its clients were unlocked again): no add; a switch
    // between two unlocked clients is not the account's business.
    await lock(c.account);
    await unlock(c.c1);
    await unlock(c.c2);
    before = await everything();
    expect(await add(c.s, "Fourth of C", { maxClients: 10 })).toEqual({ kind: "locked" });
    // A replay is locked out as well: a locked account gets one answer.
    expect(await add(c.s, "Third of C", used)).toEqual({ kind: "locked" });
    expect(await everything()).toEqual(before);
    expect((await swap(c.s, c.c2)).kind).toBe("switched");
  });

  it("the arguments are checked before anything is read", async () => {
    const [a] = await pair();
    const before = await everything();
    const bad = /invalid argument/;
    await expectDbError(swap({ ...a.s, secretHash: "abc" }, a.c2), bad);
    await expectDbError(swap(a.s, a.c2, "ABC"), bad);
    await expectDbError(swap(a.s, a.c2, a.s.secretHash), bad); // the new secret is new
    await expectDbError(switchSessionClient(auth, { ...a.s, clientOrgId: a.c2, newSecretHash: fresh(), ipHmac: "1.2.3.4" }), bad); // prettier-ignore
    for (const name of ["", "   ", "x".repeat(81), "two\nlines", "tab\there", "é"])
      await expectDbError(add(a.s, name), bad);
    await expectDbError(add(a.s, "Ok", { maxClients: 0 }), bad);
    await expectDbError(add(a.s, "Ok", { budgetCurrency: "usd" }), bad);
    await expectDbError(add(a.s, "Ok", { budgetLimitMicros: -1n }), bad);
    for (const idempotencyKey of ["", "k".repeat(256), "khóa", "line\nbreak"])
      await expectDbError(add(a.s, "Ok", { idempotencyKey }), bad);
    for (const fingerprint of ["", "abc", hash("x").toUpperCase(), `${hash("x")}0`])
      await expectDbError(add(a.s, "Ok", { fingerprint }), bad);
    await expect(add(a.s, "Ok", { maxClients: 1.5 })).rejects.toBeInstanceOf(RangeError);
    expect(await everything()).toEqual(before);
    // 80 characters and an NFC name pass.
    expect((await add(a.s, "é".repeat(80))).kind).toBe("added");
  });

  it("privileges: switch and add are the auth role's only, the list is the app role's, and neither role gains a table", async () => {
    const [a] = await pair();
    const denied = /permission denied for function/;
    await expectDbError(switchSessionClient(app, { ...a.s, clientOrgId: a.c2, newSecretHash: fresh(), ipHmac: IP }), denied); // prettier-ignore
    await expectDbError(
      addClientOrg(app, {
        ...a.s,
        name: "By the app role",
        ...CONFIG,
        idempotencyKey: "k",
        fingerprint: hash("k"),
      }),
      denied,
    );
    await expectDbError(listSessionClients(auth, a.s), denied);
    await expectDbError(app.execute(sql`select * from session_client_targets(${a.person}::uuid, ${a.c1}::uuid)`), denied); // prettier-ignore
    await expectDbError(auth.execute(sql`select * from session_client_targets(${a.person}::uuid, ${a.c1}::uuid)`), denied); // prettier-ignore
    const granted = await admin<{ f: string; r: string }>(
      sql`select p.proname as f, r.rolname as r from pg_proc p
            join pg_roles r on has_function_privilege(r.oid, p.oid, 'execute')
           where p.proname in ('list_session_clients', 'switch_session_client', 'add_client_org', 'session_client_targets')
             and r.rolname like 'levyrail%' order by 1, 2`,
    );
    expect(granted).toEqual([
      { f: "add_client_org", r: "levyrail_auth" },
      { f: "list_session_clients", r: "levyrail_app" },
      { f: "list_session_clients", r: "levyrail_worker" },
      { f: "switch_session_client", r: "levyrail_auth" },
    ]);
    await expectDbError(auth.execute(sql`select 1 from sessions`), /permission denied/);
    await expectDbError(auth.execute(sql`select 1 from organizations`), /permission denied/);
    // The new event kinds name their user.
    await expectDbError(
      admin(
        sql`insert into auth_events (id, org_id, kind, occurred_at) values (gen_random_uuid(), ${a.c1}::uuid, 'client_added', clock_timestamp())`,
      ),
      /auth_events_kind_refs/,
    );
    await expectDbError(
      admin(
        sql`insert into auth_events (id, org_id, kind, occurred_at) values (gen_random_uuid(), ${a.c1}::uuid, 'session_client_switched', clock_timestamp())`,
      ),
      /auth_events_kind_refs/,
    );
  });
});

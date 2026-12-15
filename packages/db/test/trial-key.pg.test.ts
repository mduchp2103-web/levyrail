// A trial agent key that expires 24 hours after it was made (migration 0070; ADR-005 §10).
// Tenants A and B, an agent and a user each. The clock is the database's: a key "at 23 h 59 min"
// is a row whose `created_at` lies that far back, written by the table owner.
import { createHmac, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ApiKeyError,
  ApiKeyLimitError,
  type Db,
  actionAgents,
  apiKeys,
  createApiKey,
  revokeApiKey,
  users,
  verifyApiKey,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PEPPER = "p".repeat(32);
const DAY_MS = 24 * 60 * 60 * 1000;

describePg("trial API key: expiry after 24 hours (0070)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  type K = "A" | "B";
  const ten = {} as Record<K, { org: string; user: string; agent: string }>;

  const tenant = async (name: string) => {
    const org = await createOrg(pgx.admin, name);
    const [u] = await pgx.admin
      .insert(users)
      .values({ orgId: org, displayName: `${name} one` })
      .returning({ id: users.id });
    const [a] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: org, name: "writer" })
      .returning({ id: actionAgents.id });
    return { org, user: u?.id ?? "", agent: a?.id ?? "" };
  };
  const byPerson = (k: K, max: number, o: { trial?: boolean; human?: boolean } = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      createApiKey(tx, ten[k].org, [o.human ? "approvals:decide" : "actions:write"], {
        pepper: PEPPER,
        ...(o.human ? { userId: ten[k].user } : { agentId: ten[k].agent }),
        ...(o.trial === undefined ? {} : { trial: o.trial }),
        createdBy: { userId: ten[k].user, maxLiveKeys: max },
      }),
    );
  /** An agent key of tenant k written by the owner, made `age` ago; trial unless `expires` says otherwise. */
  const aged = async (k: K, age: string, expires = "t.created_at + interval '24 hours'") => {
    const prefix = `lr_test_${randomBytes(4).toString("hex")}`;
    const secret = randomBytes(32).toString("base64url");
    const hash = createHmac("sha256", PEPPER).update(secret, "utf8").digest("hex");
    const rows = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with t as (select statement_timestamp() - ${age}::interval as created_at)
          insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_at, expires_at)
          select gen_random_uuid(), ${ten[k].org}::uuid, ${prefix}, ${hash}, array['actions:write'], ${ten[k].agent}::uuid,
                 t.created_at, ${sql.raw(expires)} from t returning id`,
    );
    return { id: rows[0]?.id ?? "", key: `${prefix}_${secret}` };
  };
  const keyRows = (org: string) =>
    queryRows<{
      id: string;
      expires_at: string | null;
      revoked_at: string | null;
      /** `expires_at` is exactly 24 hours after `created_at` (null: no expiry). */
      day: boolean | null;
      expires_ms: number | null;
    }>(
      pgx.admin,
      sql`select id, expires_at::text, revoked_at::text, expires_at = created_at + interval '24 hours' as day,
                 trunc(extract(epoch from expires_at) * 1000)::float8 as expires_ms
          from api_keys where org_id = ${org}::uuid order by created_at, id`,
    );
  const events = (org: string) =>
    queryRows<{ kind: string; api_key_id: string | null; key_expires_at: string | null }>(
      pgx.admin,
      sql`select kind, api_key_id, key_expires_at::text from auth_events where org_id = ${org}::uuid order by occurred_at, kind`,
    );
  const verify = (key: string) => verifyApiKey(app, key, { pepper: PEPPER });
  const reasonOf = async (key: string) => {
    try {
      await verify(key);
    } catch (e) {
      if (e instanceof ApiKeyError) return e.reason;
      throw e;
    }
    return "ok";
  };
  const revokeAll = async (k: K) => {
    for (const r of await keyRows(ten[k].org))
      await withOrg(app, ten[k].org, (tx) => revokeApiKey(tx, r.id));
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ten.A = await tenant("A");
    ten.B = await tenant("B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a trial key expires exactly 24 hours after it was made, and its event says when; other keys have no expiry", async () => {
    const trial = await byPerson("A", 10, { trial: true });
    const plain = await byPerson("A", 10);
    const off = await byPerson("A", 10, { trial: false });
    const human = await byPerson("A", 10, { human: true });
    const other = await byPerson("B", 10);
    const a = new Map((await keyRows(ten.A.org)).map((r) => [r.id, r]));
    const t = a.get(trial.id);
    expect(t?.day).toBe(true);
    expect(trial.expiresAt?.getTime()).toBe(t?.expires_ms);
    expect(Math.abs((t?.expires_ms ?? 0) - Date.now() - DAY_MS)).toBeLessThan(60_000);
    for (const k of [plain, off, human]) {
      expect(a.get(k.id)?.expires_at).toBeNull();
      expect(k.expiresAt).toBeNull();
    }
    expect((await events(ten.A.org)).map((e) => [e.api_key_id, e.key_expires_at])).toEqual(
      expect.arrayContaining([
        [trial.id, t?.expires_at],
        [plain.id, null],
        [off.id, null],
        [human.id, null],
      ]),
    );
    expect(await events(ten.B.org)).toEqual([
      { kind: "api_key_created", api_key_id: other.id, key_expires_at: null },
    ]);
    // All of them work now, the trial key included.
    for (const k of [trial, plain, off, human, other]) expect(await reasonOf(k.key)).toBe("ok");
    await revokeAll("A");
    await revokeAll("B");
  });

  it("at 23 h 59 min the key works; at 24 h it is refused like a revoked key, is not revoked, and writes no event; tenant B is untouched", async () => {
    const b = await byPerson("B", 10);
    const young = await aged("A", "23 hours 59 minutes");
    const old = await aged("A", "24 hours");
    const older = await aged("A", "3 days");
    const eventsBefore = [await events(ten.A.org), await events(ten.B.org)];

    expect((await verify(young.key)).keyId).toBe(young.id);
    expect(await reasonOf(old.key)).toBe("expired");
    expect(await reasonOf(older.key)).toBe("expired");
    // The secret is still compared first: a wrong secret of an expired key is a bad secret.
    expect(await reasonOf(`${old.key.slice(0, -1)}${old.key.endsWith("A") ? "B" : "A"}`)).toBe(
      "bad_secret",
    );
    // Like a revoked key for every caller: the same error class, nothing else to tell them apart.
    await withOrg(app, ten.A.org, (tx) => revokeApiKey(tx, young.id));
    expect(await reasonOf(young.key)).toBe("revoked");
    await expect(verify(old.key)).rejects.toBeInstanceOf(ApiKeyError);
    await expect(verify(young.key)).rejects.toBeInstanceOf(ApiKeyError);

    const rows = new Map((await keyRows(ten.A.org)).map((r) => [r.id, r]));
    expect(rows.get(old.id)?.revoked_at).toBeNull();
    expect(rows.get(older.id)?.revoked_at).toBeNull();
    // Expiry writes nothing: the only new event is the revocation above.
    expect((await events(ten.A.org)).length).toBe((eventsBefore[0]?.length ?? 0) + 1);
    expect(await events(ten.B.org)).toEqual(eventsBefore[1]);
    expect((await verify(b.key)).orgId).toBe(ten.B.org);
    // An expired key can still be revoked by a person, once.
    expect(await withOrg(app, ten.A.org, (tx) => revokeApiKey(tx, old.id))).toBe("revoked");
    expect(await reasonOf(old.key)).toBe("revoked");
    await revokeAll("A");
    await revokeAll("B");
  });

  it("an ordinary key never expires, however old", async () => {
    const ancient = await aged("A", "400 days", "null::timestamptz");
    expect((await verify(ancient.key)).keyId).toBe(ancient.id);
    await revokeAll("A");
  });

  it("only an agent key can be a trial key, and only for exactly 24 hours", async () => {
    const before = [(await keyRows(ten.A.org)).length, (await events(ten.A.org)).length];
    // A human key, or a key of no principal, asked as trial: refused before any statement.
    await expect(byPerson("A", 10, { trial: true, human: true })).rejects.toThrow(RangeError);
    await expect(
      withOrg(app, ten.A.org, (tx) =>
        createApiKey(tx, ten.A.org, ["actions:write"], { pepper: PEPPER, trial: true }),
      ),
    ).rejects.toThrow(RangeError);
    // The database says the same to any writer, the owner included.
    const insert = (who: Db, principal: string, expires: string) =>
      who.execute(
        sql`insert into api_keys (id, org_id, prefix, secret_hash, scopes, ${sql.raw(principal)}, expires_at)
            values (gen_random_uuid(), ${ten.A.org}::uuid, ${`lr_test_${randomBytes(4).toString("hex")}`}, ${"0".repeat(64)},
                    array[${principal === "user_id" ? "approvals:decide" : "actions:write"}],
                    ${principal === "user_id" ? ten.A.user : ten.A.agent}::uuid,
                    ${sql.raw(expires)})`,
      );
    for (const who of [pgx.admin, "app"] as const) {
      const run = (principal: string, expires: string) =>
        who === "app"
          ? withOrg(app, ten.A.org, (tx) => insert(tx, principal, expires))
          : insert(who, principal, expires);
      await expectDbError(
        run("user_id", "now() + interval '24 hours'"),
        /api_keys: only an agent key expires/,
      );
      for (const span of ["23 hours 59 minutes", "24 hours 1 second", "48 hours", "30 days"])
        await expectDbError(
          run("agent_id", `now() + interval '${span}'`),
          /api_keys: a trial key expires 24 hours after it is created/,
        );
      await expectDbError(
        run("agent_id", "now() - interval '1 hour'"),
        /api_keys_expiry_after_creation|a trial key expires 24 hours/,
      );
    }
    expect([(await keyRows(ten.A.org)).length, (await events(ten.A.org)).length]).toEqual(before);
  });

  it("an expired key does not count toward the limit; a trial key that has not expired does; tenant B's count is its own", async () => {
    await aged("A", "24 hours");
    await aged("A", "5 days");
    await byPerson("B", 2);
    await byPerson("B", 2);
    await expect(byPerson("B", 2, { trial: true })).rejects.toBeInstanceOf(ApiKeyLimitError);
    // A has two keys in the table, both expired: the limit of 2 leaves room for two more.
    await byPerson("A", 2, { trial: true });
    const young = await aged("A", "23 hours 59 minutes");
    await expect(byPerson("A", 2)).rejects.toBeInstanceOf(ApiKeyLimitError);
    await expect(byPerson("A", 2, { trial: true })).rejects.toBeInstanceOf(ApiKeyLimitError);
    await withOrg(app, ten.A.org, (tx) => revokeApiKey(tx, young.id));
    await byPerson("A", 2);
    await expect(byPerson("A", 2)).rejects.toBeInstanceOf(ApiKeyLimitError);
    await revokeAll("A");
    await revokeAll("B");
  });

  it("expires_at never changes after the insert, for the app role, the owner or a revocation", async () => {
    const trial = await byPerson("A", 10, { trial: true });
    const plain = await byPerson("A", 10);
    const before = await keyRows(ten.A.org);
    const changes = [
      sql`update api_keys set expires_at = expires_at + interval '1 day' where id = ${trial.id}::uuid`,
      sql`update api_keys set expires_at = null where id = ${trial.id}::uuid`,
      sql`update api_keys set expires_at = created_at + interval '24 hours' where id = ${plain.id}::uuid`,
      sql`update api_keys set expires_at = expires_at + interval '1 day', revoked_at = now() where id = ${trial.id}::uuid`,
    ];
    for (const change of changes) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(change)),
        /permission denied|only allowed change is a revocation/,
      );
      await expectDbError(pgx.admin.execute(change), /only allowed change is a revocation/);
      // With the switch of revoke_api_key() set by hand: still only the revocation itself.
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.api_key_revoke', 'on', true)`);
          await tx.execute(change);
        }),
        /only allowed change is a revocation/,
      );
    }
    expect(await keyRows(ten.A.org)).toEqual(before);
    expect(await withOrg(app, ten.A.org, (tx) => revokeApiKey(tx, trial.id))).toBe("revoked");
    const after = new Map((await keyRows(ten.A.org)).map((r) => [r.id, r]));
    const was = before.find((r) => r.id === trial.id);
    expect(after.get(trial.id)?.expires_at).toEqual(was?.expires_at);
    expect(after.get(trial.id)?.revoked_at).not.toBeNull();
    await revokeAll("A");
  });

  it("the functions of 0070 are pinned: definer rights, a fixed search_path, no grant beyond the key lookup", async () => {
    await expectDbError(
      app.execute(sql`select check_api_key_expiry()`),
      /permission denied for function|trigger functions can only be called as triggers/,
    );
    const fns = await queryRows<{
      name: string;
      secdef: boolean;
      config: string[] | null;
      grantees: string[];
    }>(
      pgx.admin,
      sql`select p.oid::regprocedure::text as name, p.prosecdef as secdef, p.proconfig as config,
                 array(select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end
                       from aclexplode(p.proacl) a
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as grantees
          from pg_proc p
          where p.pronamespace = 'public'::regnamespace
            and p.proname in ('check_api_key_expiry', 'find_api_key', 'check_api_key_creator', 'record_api_key_event')
          order by 1`,
    );
    const PATH = ["search_path=pg_catalog, public, pg_temp"];
    expect(fns).toEqual([
      { name: "check_api_key_creator()", secdef: true, config: PATH, grantees: [] },
      { name: "check_api_key_expiry()", secdef: false, config: PATH, grantees: [] },
      { name: "find_api_key(text)", secdef: true, config: PATH, grantees: ["levyrail_app"] },
      { name: "record_api_key_event()", secdef: true, config: PATH, grantees: [] },
    ]);
    // The lookup tells "expired" from the database clock and gives away nothing new by org.
    const [row] = await pgx.admin
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.orgId, ten.B.org))
      .limit(1);
    const found = await queryRows<Record<string, unknown>>(
      app,
      sql`select * from find_api_key(${row?.prefix ?? ""})`,
    );
    expect(Object.keys(found[0] ?? {}).sort()).toEqual(
      [
        "agent_id",
        "expired",
        "id",
        "locked",
        "org_id",
        "revoked_at",
        "role",
        "sandbox",
        "scopes",
        "secret_hash",
        "user_id",
      ].sort(),
    );
    expect(found[0]?.expired).toBe(false);
  });
});

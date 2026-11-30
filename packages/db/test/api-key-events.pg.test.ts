// Who created and who revoked an API key, the limit of live keys and the audit events
// (migration 0033; docs/lev-006/spec-api-key-events.md; ADR-005 §2.9). Tenants A and B, and an
// agency parent P with its client C.
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ApiKeyLimitError,
  type Db,
  actionAgents,
  apiKeys,
  createApiKey,
  revokeApiKey,
  users,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PEPPER = "p".repeat(32);

describePg("API key creator, revoker, limit and events (0033)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  type K = "A" | "B" | "P" | "C";
  const ten = {} as Record<K, { org: string; user: string; user2: string; agent: string }>;

  const tenant = async (name: string, parent: string | null = null, kind?: "platform") => {
    const org = await createOrg(pgx.admin, name, kind ?? "seller", parent);
    const u = await pgx.admin
      .insert(users)
      .values([
        { orgId: org, displayName: `${name} one` },
        { orgId: org, displayName: `${name} two` },
      ])
      .returning({ id: users.id });
    const [a] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: org, name: "writer" })
      .returning({ id: actionAgents.id });
    return { org, user: u[0]?.id ?? "", user2: u[1]?.id ?? "", agent: a?.id ?? "" };
  };
  const events = (org: string) =>
    queryRows<{ kind: string; user_id: string | null; api_key_id: string | null }>(
      pgx.admin,
      sql`select kind, user_id, api_key_id from auth_events where org_id = ${org}::uuid
          order by occurred_at, kind`,
    );
  const live = async (org: string) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from api_keys where org_id = ${org}::uuid and revoked_at is null`,
      )
    )[0]?.n;
  const total = async (org: string) =>
    (await pgx.admin.select().from(apiKeys).where(eq(apiKeys.orgId, org))).length;
  /** A key made by a person of tenant k (an agent key unless `human`). */
  const byPerson = (k: K, max: number, o: { human?: boolean; user?: string; org?: string } = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      createApiKey(tx, o.org ?? ten[k].org, [o.human ? "approvals:decide" : "actions:write"], {
        pepper: PEPPER,
        ...(o.human ? { userId: o.user ?? ten[k].user } : { agentId: ten[k].agent }),
        createdBy: { userId: ten[k].user, maxLiveKeys: max },
      }),
    );
  const byScript = (k: K) =>
    withOrg(app, ten[k].org, (tx) =>
      createApiKey(tx, ten[k].org, ["actions:write"], { pepper: PEPPER, agentId: ten[k].agent }),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ten.A = await tenant("A");
    ten.B = await tenant("B");
    ten.P = await tenant("Agency", null, "platform");
    ten.C = await tenant("Client", ten.P.org);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a key created by a person: the creator is stored and one event names the user, in the same transaction", async () => {
    const agent = await byPerson("A", 10);
    const human = await byPerson("A", 10, { human: true });
    const rows = await pgx.admin.select().from(apiKeys).where(eq(apiKeys.orgId, ten.A.org));
    expect(rows.map((r) => [r.id, r.createdByUserId, r.revokedByUserId]).sort()).toEqual(
      [
        [agent.id, ten.A.user, null],
        [human.id, ten.A.user, null],
      ].sort(),
    );
    expect((await events(ten.A.org)).map((e) => [e.kind, e.user_id, e.api_key_id]).sort()).toEqual(
      [
        ["api_key_created", ten.A.user, agent.id],
        ["api_key_created", ten.A.user, human.id],
      ].sort(),
    );
    expect(await events(ten.B.org)).toEqual([]);
    // Rolled back together: no key, no event.
    const before = [(await events(ten.A.org)).length, await total(ten.A.org)];
    await expect(
      withOrg(app, ten.A.org, async (tx) => {
        await createApiKey(tx, ten.A.org, ["actions:write"], {
          pepper: PEPPER,
          agentId: ten.A.agent,
          createdBy: { userId: ten.A.user, maxLiveKeys: 10 },
        });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect([(await events(ten.A.org)).length, await total(ten.A.org)]).toEqual(before);
  });

  it("a key made by a script: as before, with an event that names no user", async () => {
    const k = await byScript("B");
    const [row] = await pgx.admin.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect([row?.createdByUserId, row?.revokedByUserId]).toEqual([null, null]);
    expect(await events(ten.B.org)).toEqual([
      { kind: "api_key_created", user_id: null, api_key_id: k.id },
    ]);
  });

  it("revocation by a person: revoker stored, one event at revoked_at, and nothing more the second time", async () => {
    const k = await byPerson("A", 10);
    const at = new Date("2027-01-05T10:00:00Z");
    const n = (await events(ten.A.org)).length;
    expect(
      await withOrg(app, ten.A.org, (tx) =>
        revokeApiKey(tx, k.id, at, { revokedByUserId: ten.A.user2 }),
      ),
    ).toBe("revoked");
    const [row] = await pgx.admin.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect([row?.revokedByUserId, row?.revokedAt?.toISOString()]).toEqual([
      ten.A.user2,
      at.toISOString(),
    ]);
    const ev = await queryRows<{ user_id: string; occurred_at: Date }>(
      pgx.admin,
      sql`select user_id, occurred_at from auth_events where kind = 'api_key_revoked' and api_key_id = ${k.id}::uuid`,
    );
    expect(ev.map((e) => [e.user_id, new Date(e.occurred_at).toISOString()])).toEqual([
      [ten.A.user2, at.toISOString()],
    ]);
    const old = await queryRows<{ kind: string }>(
      pgx.admin,
      sql`select kind from api_key_events where api_key_id = ${k.id}::uuid`,
    );
    expect(old).toEqual([{ kind: "revoked" }]);
    expect(
      await withOrg(app, ten.A.org, (tx) =>
        revokeApiKey(tx, k.id, new Date(), { revokedByUserId: ten.A.user }),
      ),
    ).toBe("already_revoked");
    expect((await events(ten.A.org)).length).toBe(n + 1);
    const [again] = await pgx.admin.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect(again?.revokedByUserId).toBe(ten.A.user2);
    // Without a person: an event with no user, as for a script.
    const s = await byScript("A");
    expect(await withOrg(app, ten.A.org, (tx) => revokeApiKey(tx, s.id))).toBe("revoked");
    const sev = await queryRows<{ user_id: string | null }>(
      pgx.admin,
      sql`select user_id from auth_events where kind = 'api_key_revoked' and api_key_id = ${s.id}::uuid`,
    );
    expect(sev).toEqual([{ user_id: null }]);
  });

  it("two concurrent revocations of one key: one wins, one event", async () => {
    const k = await byPerson("A", 10);
    const out = await Promise.all(
      [ten.A.user, ten.A.user2].map((u) =>
        withOrg(app, ten.A.org, (tx) => revokeApiKey(tx, k.id, new Date(), { revokedByUserId: u })),
      ),
    );
    expect([...out].sort()).toEqual(["already_revoked", "revoked"]);
    const ev = await queryRows(
      pgx.admin,
      sql`select 1 from auth_events where kind = 'api_key_revoked' and api_key_id = ${k.id}::uuid`,
    );
    expect(ev).toHaveLength(1);
  });

  it("the limit counts live keys of the org only; at the limit nothing is written", async () => {
    const T = await tenant("Limit");
    const U = await tenant("Other");
    (ten as Record<string, typeof T>).T = T;
    (ten as Record<string, typeof T>).U = U;
    const mk = (k: string, max: number) => byPerson(k as K, max);
    const first = await mk("T", 3);
    await mk("T", 3);
    await byScript("T" as K); // a script key is a live key too
    const before = [await total(T.org), (await events(T.org)).length];
    const refused = await mk("T", 3).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiKeyLimitError);
    expect((refused as Error).cause).toBeInstanceOf(Error);
    expect([await total(T.org), (await events(T.org)).length]).toEqual(before);
    // Another tenant with the same limit is not affected, and its keys do not count for T.
    await mk("U", 3);
    await mk("U", 3);
    await mk("U", 3);
    await expect(mk("U", 3)).rejects.toBeInstanceOf(ApiKeyLimitError);
    await expect(mk("T", 3)).rejects.toBeInstanceOf(ApiKeyLimitError);
    // A script key is never refused; a higher limit lets one more in; a revocation frees a slot.
    await byScript("T" as K);
    expect(await live(T.org)).toBe(4);
    await expect(mk("T", 4)).rejects.toBeInstanceOf(ApiKeyLimitError);
    await mk("T", 5);
    await expect(mk("T", 5)).rejects.toBeInstanceOf(ApiKeyLimitError);
    await withOrg(app, T.org, (tx) =>
      revokeApiKey(tx, first.id, new Date(), { revokedByUserId: T.user }),
    );
    await mk("T", 5);
    expect(await live(T.org)).toBe(5);
  });

  it("concurrent creates at limit − 1: exactly one key, the others are the limit error", async () => {
    for (const name of ["Race one", "Race two"]) {
      const R = await tenant(name);
      (ten as Record<string, typeof R>).R = R;
      await byPerson("R" as K, 3);
      await byPerson("R" as K, 3);
      const out = await Promise.allSettled(Array.from({ length: 6 }, () => byPerson("R" as K, 3)));
      expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      for (const o of out)
        if (o.status === "rejected") expect(o.reason).toBeInstanceOf(ApiKeyLimitError);
      expect(await live(R.org)).toBe(3);
      expect((await events(R.org)).filter((e) => e.kind === "api_key_created")).toHaveLength(3);
    }
  });

  it("one statement cannot pass the limit: rows of the same insert are counted", async () => {
    const M = await tenant("Many");
    const many = (n: number, max: string) =>
      withOrg(app, M.org, async (tx) => {
        await tx.execute(sql`select set_config('levyrail.max_live_keys', ${max}, true)`);
        await tx.execute(sql`
          insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_by_user_id)
          select gen_random_uuid(), ${M.org}::uuid, 'lr_test_many' || lpad(g::text, 4, '0'), ${"d".repeat(64)},
                 array['actions:write'], ${M.agent}::uuid, ${M.user}::uuid
          from generate_series(1, ${n}::int) g`);
      });
    await expect(many(5, "2")).rejects.toMatchObject({ cause: { code: "LRK01" } });
    expect(await total(M.org)).toBe(0);
    await many(2, "2");
    expect(await total(M.org)).toBe(2);
    expect((await events(M.org)).map((e) => [e.kind, e.user_id])).toEqual([
      ["api_key_created", M.user],
      ["api_key_created", M.user],
    ]);
  });

  it("a creator needs the org of the transaction, and READ COMMITTED", async () => {
    const before = await total(ten.B.org);
    const row = sql`
      insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_by_user_id)
      values (gen_random_uuid(), ${ten.B.org}::uuid, 'lr_test_noorg001', ${"e".repeat(64)},
              array['actions:write'], ${ten.B.agent}::uuid, ${ten.B.user}::uuid)`;
    // No org in the transaction: the owner (no RLS) is refused by the trigger, the app role by RLS.
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.max_live_keys', '10', true)`);
        await tx.execute(row);
      }),
      /organization of the session only/,
    );
    await expectDbError(
      app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.max_live_keys', '10', true)`);
        await tx.execute(row);
      }),
      /organization of the session only|row-level security/,
    );
    for (const isolationLevel of ["repeatable read", "serializable"] as const)
      await expectDbError(
        app.transaction(
          async (tx) => {
            await tx.execute(sql`select set_config('app.org_id', ${ten.B.org}, true)`);
            await tx.execute(sql`select set_config('levyrail.max_live_keys', '10', true)`);
            await tx.execute(row);
          },
          { isolationLevel },
        ),
        /READ COMMITTED only/,
      );
    expect(await total(ten.B.org)).toBe(before);
  });

  it("a creator without a readable limit is refused, and nothing is written", async () => {
    const before = await total(ten.B.org);
    const insert = (setting: string | null) =>
      withOrg(app, ten.B.org, async (tx) => {
        if (setting !== null)
          await tx.execute(sql`select set_config('levyrail.max_live_keys', ${setting}, true)`);
        await tx.insert(apiKeys).values({
          orgId: ten.B.org,
          prefix: `lr_test_${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`,
          secretHash: "a".repeat(64),
          scopes: ["actions:write"],
          agentId: ten.B.agent,
          createdByUserId: ten.B.user,
        });
      });
    for (const setting of [null, "", "0", "-1", "ten", "1001", "10000", "1.5", " 5", "5; "])
      await expectDbError(insert(setting), /max_live_keys is not set to 1\.\.1000/);
    for (const max of [0, -1, 1001, 1.5, Number.NaN])
      await expect(byPerson("B", max)).rejects.toBeInstanceOf(RangeError);
    expect(await total(ten.B.org)).toBe(before);
    await insert("1000");
    expect(await total(ten.B.org)).toBe(before + 1);
    // The count needs a fresh snapshot: a person's key is not created under REPEATABLE READ.
    await expectDbError(
      app.transaction(
        async (tx) => {
          await tx.execute(sql`select set_config('app.org_id', ${ten.B.org}, true)`);
          await createApiKey(tx, ten.B.org, ["actions:write"], {
            pepper: PEPPER,
            agentId: ten.B.agent,
            createdBy: { userId: ten.B.user, maxLiveKeys: 10 },
          });
        },
        { isolationLevel: "repeatable read" },
      ),
      /READ COMMITTED only/,
    );
  });

  it("tenant: the creator and the revoker are users of the key's org, and a person creates in the session's org only", async () => {
    const mk = (session: K, org: K, creator: string) =>
      withOrg(app, ten[session].org, (tx) =>
        createApiKey(tx, ten[org].org, ["actions:write"], {
          pepper: PEPPER,
          agentId: ten[org].agent,
          createdBy: { userId: creator, maxLiveKeys: 10 },
        }),
      );
    const before = [await total(ten.A.org), await total(ten.B.org), await total(ten.C.org)];
    // A user of B as creator of A's key; B's session creating in A.
    await expectDbError(
      mk("A", "A", ten.B.user),
      /creator is not a user of the key's organization/,
    );
    await expectDbError(
      mk("B", "A", ten.B.user),
      /organization of the session only|row-level security/,
    );
    await expectDbError(
      mk("B", "A", ten.A.user),
      /organization of the session only|row-level security/,
    );
    // The agency sees its client, but a person of the agency does not mint keys in the client.
    await expectDbError(mk("P", "C", ten.P.user), /organization of the session only/);
    await expectDbError(mk("P", "C", ten.C.user), /organization of the session only/);
    expect([await total(ten.A.org), await total(ten.B.org), await total(ten.C.org)]).toEqual(
      before,
    );
    // Revoker of another org; a key of another tenant is not found.
    const a = await byPerson("A", 50);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        revokeApiKey(tx, a.id, new Date(), { revokedByUserId: ten.B.user }),
      ),
      /revoker is not a user of the key's organization/,
    );
    await expectDbError(
      withOrg(app, ten.B.org, (tx) =>
        revokeApiKey(tx, a.id, new Date(), { revokedByUserId: ten.B.user }),
      ),
      /not found/,
    );
    expect(
      (await pgx.admin.select().from(apiKeys).where(eq(apiKeys.id, a.id)))[0]?.revokedAt,
    ).toBeNull();
    // The agency may still revoke its client's key (unchanged), with no person or one of the client.
    const c = await byPerson("C", 50);
    await expectDbError(
      withOrg(app, ten.P.org, (tx) =>
        revokeApiKey(tx, c.id, new Date(), { revokedByUserId: ten.P.user }),
      ),
      /revoker is not a user of the key's organization/,
    );
    expect(await withOrg(app, ten.P.org, (tx) => revokeApiKey(tx, c.id))).toBe("revoked");
    expect((await events(ten.C.org)).map((e) => [e.kind, e.user_id])).toEqual([
      ["api_key_created", ten.C.user],
      ["api_key_revoked", null],
    ]);
    expect((await events(ten.P.org)).length).toBe(0);
  });

  it("a human key made by a person is that person's own", async () => {
    await expectDbError(
      byPerson("A", 50, { human: true, user: ten.A.user2 }),
      /a human key belongs to the user who creates it/,
    );
    const k = await byPerson("A", 50, { human: true });
    const [row] = await pgx.admin.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect([row?.userId, row?.createdByUserId]).toEqual([ten.A.user, ten.A.user]);
  });

  it("the creator and the revoker cannot be changed afterwards by any statement, of the app role or the owner", async () => {
    const k = await byPerson("A", 50);
    const s = await byScript("A");
    const attempts = [
      sql`update api_keys set created_by_user_id = ${ten.A.user2}::uuid where id = ${k.id}::uuid`,
      sql`update api_keys set created_by_user_id = null where id = ${k.id}::uuid`,
      sql`update api_keys set created_by_user_id = ${ten.A.user}::uuid where id = ${s.id}::uuid`,
      sql`update api_keys set revoked_by_user_id = ${ten.A.user}::uuid where id = ${k.id}::uuid`,
    ];
    for (const q of attempts) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
      await expectDbError(
        pgx.admin.execute(q),
        /only allowed change is a revocation|api_keys_revoker_needs_revocation/,
      );
      // Even with the revocation switch on, the creator stays and a revoker needs a revocation.
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.api_key_revoke', 'on', true)`);
          await tx.execute(q);
        }),
        /only allowed change is a revocation|api_keys_revoker_needs_revocation/,
      );
    }
    // Not even as part of a revocation: the creator stays.
    for (const creator of [sql`${ten.A.user2}::uuid`, sql`null`])
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.api_key_revoke', 'on', true)`);
          await tx.execute(
            sql`update api_keys set revoked_at = now(), created_by_user_id = ${creator} where id = ${k.id}::uuid`,
          );
        }),
        /only allowed change is a revocation/,
      );
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.api_key_revoke', 'on', true)`);
        await tx.execute(
          sql`update api_keys set revoked_at = now(), created_by_user_id = ${ten.A.user}::uuid where id = ${s.id}::uuid`,
        );
      }),
      /only allowed change is a revocation/,
    );
    // A revoked key keeps its revoker.
    await withOrg(app, ten.A.org, (tx) =>
      revokeApiKey(tx, k.id, new Date(), { revokedByUserId: ten.A.user }),
    );
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.api_key_revoke', 'on', true)`);
        await tx.execute(
          sql`update api_keys set revoked_by_user_id = ${ten.A.user2}::uuid where id = ${k.id}::uuid`,
        );
      }),
      /only allowed change is a revocation/,
    );
    // A key cannot be inserted already carrying a revoker.
    await expectDbError(
      pgx.admin.execute(sql`
        insert into api_keys (id, org_id, prefix, secret_hash, scopes, revoked_at, revoked_by_user_id)
        values (gen_random_uuid(), ${ten.A.org}::uuid, 'lr_test_zzzzzzz1', ${"b".repeat(64)}, array['actions:read'], now(), ${ten.A.user}::uuid)`),
      /created without a revoker/,
    );
  });

  it("the app role still writes no auth event itself; the new functions are pinned and not callable", async () => {
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(sql`insert into auth_events (id, org_id, kind, occurred_at)
                       values (gen_random_uuid(), ${ten.A.org}::uuid, 'account_created', now())`),
      ),
      /permission denied|row-level security/,
    );
    for (const f of ["check_api_key_creator()", "record_api_key_event()"])
      await expectDbError(
        app.execute(sql.raw(`select ${f}`)),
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
            and p.proname in ('check_api_key_creator', 'record_api_key_event', 'revoke_api_key', 'guard_api_keys')
          order by 1`,
    );
    const PATH = ["search_path=pg_catalog, public, pg_temp"];
    expect(fns).toEqual([
      { name: "check_api_key_creator()", secdef: true, config: PATH, grantees: [] },
      {
        name: "guard_api_keys()",
        secdef: false,
        config: PATH,
        grantees: expect.any(Array) as string[],
      },
      { name: "record_api_key_event()", secdef: true, config: PATH, grantees: [] },
      {
        name: "revoke_api_key(uuid,timestamp with time zone)",
        secdef: true,
        config: PATH,
        grantees: ["levyrail_app"],
      },
      {
        name: "revoke_api_key(uuid,timestamp with time zone,uuid)",
        secdef: true,
        config: PATH,
        grantees: ["levyrail_app"],
      },
    ]);
  });

  it("temporary tables of the caller named like the real ones do not move the limit or the checks", async () => {
    const S = await tenant("Shadow");
    (ten as Record<string, typeof S>).S = S;
    await byPerson("S" as K, 1);
    const client = new pg.Client(pgx.adminPool.options);
    await client.connect();
    try {
      await client.query("begin");
      await client.query("set local role levyrail_app");
      await client.query("select set_config('app.org_id', $1, true)", [S.org]);
      await client.query("select set_config('levyrail.max_live_keys', '1', true)");
      await client.query("create temp table api_keys (org_id uuid, revoked_at timestamptz)");
      await client.query("create temp table users (id uuid, org_id uuid)");
      await client.query("insert into pg_temp.users values ($1, $2)", [ten.B.user, S.org]);
      await expect(
        client.query(
          `insert into public.api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_by_user_id)
           values (gen_random_uuid(), $1, 'lr_test_shadow01', $2, array['actions:write'], $3, $4)`,
          [S.org, "c".repeat(64), S.agent, S.user],
        ),
      ).rejects.toMatchObject({ code: "LRK01" });
    } finally {
      await client.query("rollback").catch(() => undefined);
      await client.end();
    }
    expect(await live(S.org)).toBe(1);
  });
});

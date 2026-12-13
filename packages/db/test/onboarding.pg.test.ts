import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, readOnboarding, withOrg } from "../src/index.js";
import { type Tenant, T0, action, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

// readOnboarding (api-spec §4.17): six steps read from the session's org only. Rows are seeded as
// the owner with triggers off (session_replication_role = replica): this tests the read, not the
// writers, which have their own tests. Three orgs with a site each: an account A, its client C,
// and an unrelated B.
type K = "A" | "B" | "C";
const NONE = {
  agent_key: false,
  agent_called: false,
  sandbox_action: false,
  person_decided: false,
  chat_connected: false,
  policy_published: false,
};

// The tests run in order and build on each other: B gains its key (2nd test) and its Slack
// installation (3rd) before the 4th checks all six steps.
describePg("readOnboarding (api-spec §4.17, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;

  const read = (k: K, userId = ten[k].user) =>
    withOrg(app, ten[k].org, (tx) => readOnboarding(tx, { userId }));
  const seed = (...qs: SQL[]) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      for (const q of qs) await tx.execute(q);
    });
  const agentKey = (k: K, o: { revoked?: boolean; expires?: string; sandbox?: boolean } = {}) =>
    seed(sql`insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, revoked_at, expires_at, sandbox, created_at)
      values (gen_random_uuid(), ${ten[k].org}::uuid, ${`lr_test_${hex(String(Math.random())).slice(0, 8)}`}, ${hex("s")},
              array['actions:write'], ${ten[k].agent}::uuid,
              ${o.revoked === true ? sql`now()` : sql`null`}, ${o.expires ?? null}::timestamptz,
              ${o.sandbox === true},
              coalesce(least(now(), ${o.expires ?? null}::timestamptz - interval '1 day'), now()))`);
  const identity = (k: K, user: string, state: "pending" | "live" | "revoked") =>
    seed(sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at, confirmed_at, revoked_at)
      values (gen_random_uuid(), ${ten[k].org}::uuid, ${user}::uuid, 'telegram', ${hex(String(Math.random())).slice(0, 9)}, '9', 'x', ${state}, now(),
              ${state === "pending" ? sql`null` : sql`now()`}, ${state === "revoked" ? sql`now()` : sql`null`})`);
  const slack = (k: K, revoked: boolean) => {
    const id = crypto.randomUUID();
    return seed(sql`insert into slack_installations (id, org_id, team_id, credential_ref, installed_by_user_id, installed_at, revoked_at, revoked_by_user_id)
      values (${id}::uuid, ${ten[k].org}::uuid, ${`T${hex(id).slice(0, 8).toUpperCase()}`}, ${`slack-installation/${id}`},
              ${ten[k].user}::uuid, now(), ${revoked ? sql`now()` : sql`null`}, ${revoked ? sql`${ten[k].user}::uuid` : sql`null`})`);
  };
  const policy = (k: K, version: number) =>
    seed(sql`insert into policies (id, org_id, version, document, document_hash, created_by_user_id)
      values (gen_random_uuid(), ${ten[k].org}::uuid, ${version}, '{}'::jsonb, ${hex(`p${String(version)}`)}, ${ten[k].user}::uuid)`);
  const anAction = async (k: K, key: string, sandbox = false) => {
    const w = await workflow(pgx.admin, ten[k], key);
    const a = await action(pgx.admin, ten[k], w, key);
    if (sandbox) await seed(sql`update actions set sandbox = true where id = ${a.id}::uuid`);
    return a;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    const a = await createOrg(pgx.admin, "Agency");
    const c = await createOrg(pgx.admin, "Client", "seller", a);
    ten.A = await tenant(pgx.admin, "A", 6, a);
    ten.C = await tenant(pgx.admin, "C", 6, c);
    ten.B = await tenant(pgx.admin, "B", 6);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a new org has every step false, and the default policy version 1 does not count", async () => {
    for (const k of ["A", "B", "C"] as const) await policy(k, 1);
    for (const k of ["A", "B", "C"] as const) expect(await read(k)).toEqual(NONE);
  });

  it("agent_key: a live agent key only; revoked, expired and person keys do not count", async () => {
    await agentKey("B", { revoked: true });
    await agentKey("B", { expires: "2001-01-01T00:00:00Z" });
    await seed(sql`insert into api_keys (id, org_id, prefix, secret_hash, scopes, user_id)
      values (gen_random_uuid(), ${ten.B.org}::uuid, 'lr_test_person01', ${hex("p")}, array['actions:read'], ${ten.B.user}::uuid)`);
    expect((await read("B")).agent_key).toBe(false);
    await agentKey("B", { expires: "2999-01-01T00:00:00Z", sandbox: true });
    expect((await read("B")).agent_key).toBe(true);
  });

  it("chat_connected: the caller's live identity, or the org's live Slack installation", async () => {
    const [u] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${ten.B.org}::uuid, 'Other') returning id`,
    );
    const other = u?.id;
    if (other === undefined) throw new Error("no user");
    await identity("B", ten.B.user, "pending");
    await identity("B", ten.B.user, "revoked");
    await identity("B", other, "live");
    await slack("B", true);
    expect((await read("B")).chat_connected).toBe(false);
    expect((await read("B", other)).chat_connected).toBe(true);
    // A user id of an unrelated org reads nothing true in A (RLS alone hides B; the agency case
    // in the last test pins the org filter itself).
    expect((await read("A", other)).chat_connected).toBe(false);
    await slack("B", false);
    expect((await read("B")).chat_connected).toBe(true);
  });

  it("the other steps, each from the org's own rows", async () => {
    const a = await anAction("B", "b-1");
    expect(await read("B")).toMatchObject({ agent_called: true, sandbox_action: false });
    await anAction("B", "b-2", true);
    expect((await read("B")).sandbox_action).toBe(true);
    await seed(sql`insert into approvals (id, org_id, action_id, decision, approver_user_id, snapshot_hash, decided_at)
      values (gen_random_uuid(), ${ten.B.org}::uuid, ${a.id}::uuid, 'reject', ${ten.B.user}::uuid, ${a.snapshotHash}, ${T0.toISOString()}::timestamptz)`);
    expect((await read("B")).person_decided).toBe(true);
    await policy("B", 2);
    expect(await read("B")).toEqual({
      agent_key: true,
      agent_called: true,
      sandbox_action: true,
      person_decided: true,
      chat_connected: true,
      policy_published: true,
    });
    // B's rows turn nothing true in A or its client.
    expect(await read("A")).toEqual(NONE);
    expect(await read("C")).toEqual(NONE);
  });

  it("an agency and its client never read each other's steps, although RLS shows the agency its client", async () => {
    // The agency's key first, while the client has none: it is not the client's.
    await agentKey("A");
    expect((await read("C")).agent_key).toBe(false);
    const c = await anAction("C", "c-1", true);
    await agentKey("C");
    await slack("C", false);
    await policy("C", 2);
    await seed(sql`insert into approvals (id, org_id, action_id, decision, approver_user_id, snapshot_hash, decided_at)
      values (gen_random_uuid(), ${ten.C.org}::uuid, ${c.id}::uuid, 'approve', ${ten.C.user}::uuid, ${c.snapshotHash}, ${T0.toISOString()}::timestamptz)`);
    // The agency's session sees the client's action through RLS ...
    const seen = await withOrg(app, ten.A.org, (tx) =>
      queryRows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from actions where org_id = ${ten.C.org}::uuid`,
      ),
    );
    expect(seen[0]?.n).toBe(1);
    // An agency user's live identity in the client is the client's, not the agency's.
    await identity("C", ten.A.user, "live");
    // ... yet its steps stay false but its own key; the client's are its own.
    expect(await read("A")).toEqual({ ...NONE, agent_key: true });
    expect(await read("C")).toEqual({
      agent_key: true,
      agent_called: true,
      sandbox_action: true,
      person_decided: true,
      chat_connected: true,
      policy_published: true,
    });
    expect(await read("A")).toEqual({ ...NONE, agent_key: true });
  });
});

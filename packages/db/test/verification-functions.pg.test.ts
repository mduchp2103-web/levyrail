// REAL POSTGRES: create_verification and claim_verification_job, migration 0153 (ADR-032 §3.2,
// §3.5, §3.9). Two tenants (A, B), each with its own site, agent, keys, people and accounts. The
// app creates in its own session's org; the worker claims across orgs, with a lease and a token.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, apiKeys, withOrg } from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const H = "a".repeat(64);
const H2 = "b".repeat(64);

describePg("create_verification and claim_verification_job (0153, real Postgres)", () => {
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

  interface Org extends DelegatedTenant {
    notion: string;
    slack: string;
  }
  const account = async (t: DelegatedTenant, provider: string): Promise<string> => {
    const id = randomUUID();
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Main', ${`connector/${id}`}, ${t.user}::uuid)`,
    );
    return id;
  };
  const pair = async (): Promise<[Org, Org]> => {
    const k = String(++n);
    const out: Org[] = [];
    for (const name of [`VnA${k}`, `VnB${k}`]) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      out.push({ ...t, notion: await account(t, "notion"), slack: await account(t, "slack") });
    }
    return [out[0] as Org, out[1] as Org];
  };
  /** A person of `t` with `role`, signed in (a user row with a person). */
  const person = async (t: DelegatedTenant, role: string): Promise<string> => {
    const [p] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into people (id, email) values (gen_random_uuid(), ${`p-${randomUUID()}@example.test`})
          returning id`,
    );
    const [u] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (gen_random_uuid(), ${t.org}::uuid, 'Person', ${p?.id ?? ""}::uuid, ${role}) returning id`,
    );
    return u?.id ?? "";
  };
  const key = async (
    t: DelegatedTenant,
    o: { agent?: string; user?: string; sandbox?: boolean },
  ) => {
    const tag = (0xd0000000 + ++n).toString(16);
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: t.org,
        prefix: `lr_test_${tag}`,
        secretHash: hex(`verification-functions:${tag}`),
        scopes: ["actions:write"],
        ...(o.agent === undefined ? {} : { agentId: o.agent }),
        ...(o.user === undefined ? {} : { userId: o.user }),
        ...(o.sandbox === true ? { sandbox: true } : {}),
      })
      .returning({ id: apiKeys.id });
    return k?.id ?? "";
  };

  interface Call {
    org: string;
    agent: string | null;
    key: string | null;
    user: string | null;
    account: string | null;
    since: string;
    idem: string;
    sha: string;
    provider: string;
  }
  /** create_verification in the session of `session` (the credential's org), as the app. */
  const create = async (session: Org, over: Partial<Call> = {}) => {
    const c: Call = {
      org: session.org,
      agent: session.agent,
      key: session.keys[0],
      user: null,
      account: session.notion,
      since: new Date(Date.now() - 60_000).toISOString(),
      idem: `k-${randomUUID()}`,
      sha: H,
      provider: "notion",
      ...over,
    };
    const [r] = await withOrg(app, session.org, (tx) =>
      queryRows<{ verification_id: string; replay: boolean }>(
        tx,
        sql`select * from create_verification(gen_random_uuid(), ${c.org}::uuid, ${c.agent}::uuid,
              ${c.key}::uuid, ${c.user}::uuid, 'notion.create_page', ${c.provider}, ${c.account}::uuid,
              'obj-1', ${c.since}::timestamptz, 'lite', 'sync', '{"source":"n8n"}'::jsonb, ${c.idem},
              ${c.sha}, ${H}, '{"title":"Launch notes"}'::jsonb)`,
      ),
    );
    return { id: r?.verification_id ?? "", replay: r?.replay, idem: c.idem };
  };
  const rows = (table: string, v: string) =>
    queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select * from `.append(sql.raw(table)).append(sql` where verification_id = ${v}::uuid`),
    );
  const verification = async (v: string) =>
    (
      await queryRows<Record<string, unknown>>(
        pgx.admin,
        sql`select * from verifications where id = ${v}::uuid`,
      )
    )[0];
  const claim = (limit = 100, lease = 60) =>
    queryRows<{
      job_id: string;
      claim_token: string;
      claims: number;
      verification_id: string;
      org_id: string;
      payload: unknown;
      since: string;
    }>(pgx.worker, sql`select * from claim_verification_job(${limit}, ${lease})`);
  /** Ends the lease of every claimed job of `v` (triggers off: only the clock would do it). */
  const expire = (v: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verification_jobs set lease_until = now() - interval '1 second'
            where verification_id = ${v}::uuid and status = 'claimed'`,
      );
    });

  it("an agent's call: one reading row, its created event and one queued job; a replay changes nothing", async () => {
    const [a, b] = await pair();
    const first = await create(a);
    expect(first.replay).toBe(false);
    expect(await verification(first.id)).toMatchObject({
      org_id: a.org,
      agent_id: a.agent,
      api_key_id: a.keys[0],
      state: "reading",
      idempotency_key: first.idem,
    });
    const ev = await rows("verification_events", first.id);
    expect(ev.map((e) => [e["type"], e["data"]])).toEqual([
      ["verify_only.created", { tier: "lite", wait: "sync" }],
    ]);
    const jobs = await rows("verification_jobs", first.id);
    expect(jobs.map((j) => [j["status"], j["claims"]])).toEqual([["queued", 0]]);
    // The same key and body: the same row, nothing new. Another body: a mismatch.
    expect(await create(a, { idem: first.idem })).toMatchObject({ id: first.id, replay: true });
    expect(await rows("verification_events", first.id)).toHaveLength(1);
    expect(await rows("verification_jobs", first.id)).toHaveLength(1);
    await expectDbError(create(a, { idem: first.idem, sha: H2 }), /idempotency_key_mismatch/);
    // B's key space is its own; B's session never names A's org.
    expect((await create(b, { idem: first.idem })).replay).toBe(false);
    await expectDbError(create(b, { org: a.org }), /organization .* not found/);
    await expectDbError(create(a, { account: b.notion }), /connector account .* not found/);
    await expectDbError(create(a, { account: a.slack }), /connector account .* not found/);
  });

  it("the caller is the credential's: a live non-sandbox key of the agent, or a person approver or above", async () => {
    const [a, b] = await pair();
    await expectDbError(create(a, { key: b.keys[0] }), /not a live key of this agent/);
    await expectDbError(create(a, { key: null }), /not a live key of this agent/);
    await expectDbError(create(a, { user: a.user }), /not a live key of this agent/);
    await expectDbError(
      create(a, { key: await key(a, { agent: a.agent, sandbox: true }) }),
      /sandbox_not_verifiable/,
    );
    const revoked = await key(a, { agent: a.agent });
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update api_keys set revoked_at = now() where id = ${revoked}::uuid`);
    });
    await expectDbError(create(a, { key: revoked }), /not a live key of this agent/);
    // People: approver and above, signed in; their key is stored as user:<id>:<key>.
    const viewer = await person(a, "viewer");
    const approver = await person(a, "approver");
    const asPerson = (u: string, k: string | null = null, idem = `k-${randomUUID()}`) =>
      create(a, { agent: null, key: k, user: u, idem });
    await expectDbError(asPerson(viewer), /insufficient_role/);
    await expectDbError(asPerson(a.user), /not a person of this organization/);
    await expectDbError(asPerson(await person(b, "owner")), /not a person of this organization/);
    const mine = await asPerson(approver, null, "same");
    expect(await verification(mine.id)).toMatchObject({
      agent_id: null,
      created_by_user_id: approver,
      idempotency_key: `user:${approver}:same`,
    });
    expect(await asPerson(approver, null, "same")).toMatchObject({ id: mine.id, replay: true });
    // Another person's raw key "same" is theirs; an agent's "same" is the agent's.
    const admin = await person(a, "admin");
    expect((await asPerson(admin, null, "same")).replay).toBe(false);
    expect((await create(a, { idem: "same" })).replay).toBe(false);
    // A human key must be the person's own.
    expect((await asPerson(approver, await key(a, { user: approver }))).replay).toBe(false);
    await expectDbError(
      asPerson(approver, await key(a, { user: admin })),
      /not a live key of this person/,
    );
    await expectDbError(asPerson(approver, a.keys[0]), /not a live key of this person/);
  });

  it("since is at most 7 days old and 60 seconds ahead, on the database clock", async () => {
    const [a] = await pair();
    const day = 86_400_000;
    await expectDbError(
      create(a, { since: new Date(Date.now() - 7 * day - 60_000).toISOString() }),
      /invalid_since/,
    );
    await expectDbError(
      create(a, { since: new Date(Date.now() + 120_000).toISOString() }),
      /invalid_since/,
    );
    await create(a, { since: new Date(Date.now() - 7 * day + 60_000).toISOString() });
    await create(a, { since: new Date(Date.now() + 30_000).toISOString() });
  });

  it("the worker claims each due job once, with a lease and a token; the app cannot claim", async () => {
    const [a, b] = await pair();
    const [va, vb] = [(await create(a)).id, (await create(b)).id];
    const got = await claim();
    const mine = got.filter((r) => [va, vb].includes(r.verification_id));
    expect(mine.map((r) => [r.verification_id, r.org_id, r.claims]).sort()).toEqual(
      [
        [va, a.org, 1],
        [vb, b.org, 1],
      ].sort(),
    );
    expect(mine[0]?.payload).toEqual({ title: "Launch notes" });
    expect((await claim()).filter((r) => [va, vb].includes(r.verification_id))).toEqual([]);
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.execute(sql`select * from claim_verification_job(1, 60)`)),
      /permission denied/,
    );
    await expectDbError(claim(0), /limit 1-100/);
    await expectDbError(claim(1, 601), /lease 1-600/);
    // A lost lease is claimed again, with a new token.
    const before = mine.find((r) => r.verification_id === va);
    await expire(va);
    const again = (await claim()).find((r) => r.verification_id === va);
    expect(again?.claims).toBe(2);
    expect(again?.claim_token).not.toBe(before?.claim_token);
  });

  it("a job claimed five times that lost its lease each time ends UNVERIFIABLE read_failed, with no read", async () => {
    const [a, b] = await pair();
    const [va, vb] = [(await create(a)).id, (await create(b)).id];
    for (let i = 0; i < 5; i++) {
      expect((await claim()).some((r) => r.verification_id === va)).toBe(true);
      await expire(va);
    }
    expect((await claim()).some((r) => r.verification_id === va)).toBe(false);
    expect(await verification(va)).toMatchObject({
      state: "done",
      verdict: "UNVERIFIABLE",
      code: "read_failed",
      payload: null,
    });
    expect((await rows("verification_events", va)).map((e) => [e["type"], e["data"]])).toEqual([
      ["verify_only.created", { tier: "lite", wait: "sync" }],
      ["verify_only.completed", { verdict: "UNVERIFIABLE", code: "read_failed" }],
    ]);
    expect((await rows("verification_jobs", va)).map((j) => j["status"])).toEqual(["done"]);
    expect(await rows("verification_checks", va)).toEqual([]);
    // B's verification is untouched by A's.
    expect(await verification(vb)).toMatchObject({ state: "reading", verdict: null });
  });
});

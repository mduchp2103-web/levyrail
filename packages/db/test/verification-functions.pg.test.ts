// REAL POSTGRES: create_verification and claim_verification_job, migration 0153 (ADR-032 §3.2,
// §3.5, §3.9). Two tenants (A, B), each with its own site, agent, keys, people and accounts. The
// app creates in its own session's org; the worker claims across orgs, with a lease and a token.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { H, H2, verificationWorld } from "./verification-fixtures.js";

describePg("create_verification and claim_verification_job (0153, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let w: ReturnType<typeof verificationWorld>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    w = verificationWorld(pgx, "Vn");
  });
  afterAll(async () => {
    await pgx.close();
  });
  const pair = () => w.pair();
  const person = (...a: Parameters<typeof w.person>) => w.person(...a);
  const key = (...a: Parameters<typeof w.key>) => w.key(...a);
  const create = (...a: Parameters<typeof w.create>) => w.create(...a);
  const rows = (...a: Parameters<typeof w.rows>) => w.rows(...a);
  const verification = (v: string) => w.verification(v);
  const claim = (...a: Parameters<typeof w.claim>) => w.claim(...a);
  const expire = (v: string) => w.expire(v);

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
    // A's own account, revoked: unknown like B's (C4's S1, C10's T9-1)
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update connector_accounts set revoked_at = now(), revoked_by_user_id = ${a.user}::uuid where id = ${a.notion}::uuid`,
      );
    });
    await expectDbError(create(a, { account: a.notion }), /connector account .* not found/);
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
    const noPerson = await createUser(pgx.admin, a.org, "No person", { person: false });
    await expectDbError(asPerson(noPerson), /not a person of this organization/);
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

  it("no session org is no org: create is refused (rule 2)", async () => {
    const [a] = await pair();
    // pgx.app outside withOrg: app.org_id is unset; then set to the empty string
    const call = (q: typeof pgx.app) =>
      queryRows(
        q,
        sql`select * from create_verification(gen_random_uuid(), ${a.org}::uuid, ${a.agent}::uuid,
              ${a.keys[0]}::uuid, null, 'notion.create_page', 'notion', ${a.notion}::uuid, 'obj-1',
              now() - interval '1 minute', 'lite', 'sync', null, ${`k-${randomUUID()}`}, ${H}, ${H}, '{}'::jsonb, 1000000)`,
      );
    await expectDbError(call(pgx.app), /not found/);
    await pgx.app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', '', true)`);
      await expectDbError(call(tx), /not found/);
    });
  });

  it("a replay is answered before since and the account are checked again (spec §1.6)", async () => {
    const [a] = await pair();
    const first = await create(a);
    const aged = new Date(Date.now() - 8 * 86_400_000).toISOString();
    expect(await create(a, { idem: first.idem, since: aged })).toMatchObject({
      id: first.id,
      replay: true,
    });
    await expectDbError(
      create(a, { idem: first.idem, since: aged, sha: H2 }),
      /idempotency_key_mismatch/,
    );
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

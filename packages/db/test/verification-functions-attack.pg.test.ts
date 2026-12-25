// REAL POSTGRES, attack cases for the verify-only functions (ADR-032 §3.2 to §3.5, §3.9; migrations
// 0153 and 0154) on top of the builder's acceptance files. Two tenants each. What an attacker, a
// racing client, a late worker or a bug would try: another org's session, a foreign key or agent,
// an idempotency key chosen to collide with a person's, eight racing creates, eight racing
// workers, a token of another job, a lease that ran out, a verdict that the database refuses
// half way, a duplicate that another agent made, a payload that leaks into an event.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { H2, type Org, verificationWorld } from "./verification-fixtures.js";

interface Read {
  check: string;
  result: string;
  code: string | null;
  evidence: unknown;
  checked_at: string;
}
const pass = (check = "connector_read"): Read => ({
  check,
  result: "pass",
  code: null,
  evidence: { title_sha256: "x" },
  checked_at: new Date().toISOString(),
});

describePg("verify-only functions: attack cases (0153, 0154, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Va");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const claimed = async (t: Org, over: Parameters<typeof w.create>[1] = {}) => {
    const { id } = await w.create(t, over);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    return { id, job: job?.job_id ?? "", token: job?.claim_token ?? "" };
  };
  const record = (
    job: string,
    token: string,
    reads: unknown[],
    verdict: string,
    code: string | null,
    o: { failed?: string; objectKey?: string } = {},
  ) =>
    queryRows<{ outcome: string; duplicate_of: string | null }>(
      pgx.worker,
      sql`select * from record_verification_read(${job}::uuid, ${token}::uuid, ${JSON.stringify(reads)}::jsonb,
            ${verdict}, ${code}, ${o.failed ?? null}, 'reported', ${o.objectKey ?? null})`,
    );
  const count = async (table: string, v: string): Promise<number> =>
    (await w.rows(table, v)).length;
  const chain = (err: unknown): string => {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  };
  const callCreate = (session: Org, over: Parameters<typeof w.create>[1]) =>
    w.create(session, over);

  it("another org's session cannot create in this org, with its own or the other's credentials (rule 2)", async () => {
    const [a, b] = await w.pair();
    // B's session names A as the org: the function does not see A.
    await expectDbError(
      withOrg(pgx.app, b.org, (tx) =>
        queryRows(
          tx,
          sql`select * from create_verification(gen_random_uuid(), ${a.org}::uuid, ${a.agent}::uuid, ${a.keys[0]}::uuid,
                null, 'notion.create_page', 'notion', ${a.notion}::uuid, 'o', now() - interval '1 minute', 'lite', 'sync',
                '{}'::jsonb, 'k-x', ${"a".repeat(64)}, ${H2}, '{}'::jsonb, 1000000)`,
        ),
      ),
      /not found/,
    );
    // B's session, B as the org, A's agent and key: not a key of this org.
    await expectDbError(
      callCreate(b, { agent: a.agent, key: a.keys[0] }),
      /not a live key of this agent/,
    );
    // B's agent with A's key, and A's connector account.
    await expectDbError(callCreate(b, { key: a.keys[0] }), /not a live key of this agent/);
    await expectDbError(callCreate(b, { account: a.notion }), /not found/);
    // a slack account for a notion type is the same unknown.
    await expectDbError(callCreate(b, { account: b.slack }), /not found/);
    // nothing was written anywhere by any of them.
    const [n] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from verifications`,
    );
    expect(n?.n).toBe(0);
  });

  it("an idempotency key is the caller's own: another agent, a person, and a key built to collide get their own rows", async () => {
    const [a] = await w.pair();
    const approver = await w.person(a, "approver");
    const first = await w.create(a, { idem: "shared-key" });
    // a second agent of the same org, same key text, same body: its own verification, not a replay.
    const [agent2] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into action_agents (id, org_id, name) values (gen_random_uuid(), ${a.org}::uuid, 'second') returning id`,
    );
    const key2 = await w.key(a, { agent: agent2?.id ?? "" });
    const other = await w.create(a, { agent: agent2?.id ?? "", key: key2, idem: "shared-key" });
    expect(other.replay).toBe(false);
    expect(other.id).not.toBe(first.id);
    // a person with the same text: their own, namespaced.
    const person = await w.create(a, {
      agent: null,
      key: null,
      user: approver,
      idem: "shared-key",
    });
    expect(person.replay).toBe(false);
    expect(person.id).not.toBe(first.id);
    // an agent that chooses the person's stored form of the key does not reach the person's row.
    const forged = await w.create(a, { idem: `user:${approver}:shared-key` });
    expect(forged.replay).toBe(false);
    expect(forged.id).not.toBe(person.id);
    // the person's own replay is theirs, and a body change under their key is the mismatch.
    const again = await w.create(a, { agent: null, key: null, user: approver, idem: "shared-key" });
    expect(again).toMatchObject({ id: person.id, replay: true });
    await expectDbError(
      w.create(a, { agent: null, key: null, user: approver, idem: "shared-key", sha: H2 }),
      /idempotency_key_mismatch/,
    );
    // and the agent's replay is still the agent's.
    expect(await w.create(a, { idem: "shared-key" })).toMatchObject({ id: first.id, replay: true });
  });

  it("eight racing creates with one key are one verification, one event, one job; a different body is the mismatch, never a unique violation", async () => {
    const [a] = await w.pair();
    const idem = "race-key";
    const same = await Promise.allSettled(Array.from({ length: 8 }, () => w.create(a, { idem })));
    expect(same.every((r) => r.status === "fulfilled")).toBe(true);
    const ids = new Set(same.map((r) => (r.status === "fulfilled" ? r.value.id : "")));
    expect(ids.size).toBe(1);
    expect(same.filter((r) => r.status === "fulfilled" && r.value.replay === false)).toHaveLength(
      1,
    );
    const id = [...ids][0] ?? "";
    expect(await count("verification_events", id)).toBe(1);
    expect(await count("verification_jobs", id)).toBe(1);
    // the same key with two different bodies at once: one wins, the others are the mismatch.
    const mixed = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        w.create(a, { idem: "race-key-2", sha: i % 2 === 0 ? "a".repeat(64) : H2 }),
      ),
    );
    for (const r of mixed)
      if (r.status === "rejected") expect(chain(r.reason)).toMatch(/idempotency_key_mismatch/);
    expect(mixed.some((r) => r.status === "fulfilled")).toBe(true);
    const [rows] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from verifications where idempotency_key = 'race-key-2'`,
    );
    expect(rows?.n).toBe(1);
  });

  it("a revoked connector account is not a source to verify through (T9-1): the same not-found as an unknown one, nothing written", async () => {
    const [a] = await w.pair();
    await queryRows(
      pgx.admin,
      sql`update connector_accounts set revoked_at = now(), revoked_by_user_id = ${await w.person(a, "owner")}::uuid
          where id = ${a.notion}::uuid`,
    );
    const counts = () =>
      queryRows<{ v: number; e: number; j: number }>(
        pgx.admin,
        sql`select (select count(*) from verifications)::int as v, (select count(*) from verification_events)::int as e,
                 (select count(*) from verification_jobs)::int as j`,
      );
    const before = (await counts())[0];
    await expectDbError(w.create(a), /not found|no_data_found/);
    expect((await counts())[0]).toEqual(before);
  });

  it("a refused create leaves nothing behind, whatever the reason", async () => {
    const [a, b] = await w.pair();
    const viewer = await w.person(a, "viewer");
    const before = (
      await queryRows<{ v: number; e: number; j: number }>(
        pgx.admin,
        sql`select (select count(*) from verifications)::int as v, (select count(*) from verification_events)::int as e,
                 (select count(*) from verification_jobs)::int as j`,
      )
    )[0];
    const sandboxKey = await (async () => {
      const [k] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, sandbox)
            values (gen_random_uuid(), ${a.org}::uuid, ${`lr_test_${Math.random().toString(16).slice(2, 10)}`},
                    ${"c".repeat(64)}, array['actions:write'], ${a.agent}::uuid, true) returning id`,
      );
      return k?.id ?? "";
    })();
    const otherOrgPerson = await w.person(b, "owner");
    const ownPerson = await w.person(a, "owner");
    const refused: [string, () => Promise<unknown>, RegExp][] = [
      ["a sandbox key", () => w.create(a, { key: sandboxKey }), /sandbox_not_verifiable/],
      [
        "a viewer",
        () => w.create(a, { agent: null, key: null, user: viewer }),
        /insufficient_role/,
      ],
      [
        "a person of another org",
        () => w.create(a, { agent: null, key: null, user: otherOrgPerson }),
        /not a person of this organization/,
      ],
      [
        "a person and an agent together",
        () => w.create(a, { user: ownPerson }),
        /not a live key of this agent/,
      ],
      [
        "since 8 days back",
        () => w.create(a, { since: new Date(Date.now() - 8 * 86_400_000).toISOString() }),
        /invalid_since/,
      ],
      [
        "since 2 minutes ahead",
        () => w.create(a, { since: new Date(Date.now() + 120_000).toISOString() }),
        /invalid_since/,
      ],
      [
        "a body with no hash",
        () => w.create(a, { sha: null as unknown as string }),
        /required|null value/,
      ],
    ];
    for (const [name, attempt, re] of refused)
      await expectDbError(attempt(), re).catch((e: unknown) => {
        throw new Error(`${name}: ${String(e)}`);
      });
    const after = (
      await queryRows<{ v: number; e: number; j: number }>(
        pgx.admin,
        sql`select (select count(*) from verifications)::int as v, (select count(*) from verification_events)::int as e,
                 (select count(*) from verification_jobs)::int as j`,
      )
    )[0];
    expect(after).toEqual(before);
  });

  it("eight workers claiming at once take each job once; a job claimed is not due again until its lease ends", async () => {
    const [a, b] = await w.pair();
    const made = [] as string[];
    for (let i = 0; i < 12; i++) made.push((await w.create(i % 2 === 0 ? a : b)).id);
    const batches = await Promise.all(Array.from({ length: 8 }, () => w.claim(3, 60)));
    const got = batches.flat().filter((r) => made.includes(r.verification_id));
    expect(got).toHaveLength(12);
    expect(new Set(got.map((r) => r.job_id)).size).toBe(12);
    expect(new Set(got.map((r) => r.claim_token)).size).toBe(12);
    expect(got.every((r) => r.claims === 1)).toBe(true);
    // the claim carries the org of the verification, never a body.
    for (const r of got) expect([a.org, b.org]).toContain(r.org_id);
    // nothing is due now.
    expect((await w.claim()).filter((r) => made.includes(r.verification_id))).toHaveLength(0);
    // limits of the function itself.
    for (const [limit, lease] of [
      [0, 60],
      [101, 60],
      [1, 0],
      [1, 601],
      [-1, 60],
    ] as const)
      await expectDbError(w.claim(limit, lease), /limit 1-100, lease 1-600/);
  });

  it("no tenant and no app role runs the worker's functions, nor the give-up helper (rule 2)", async () => {
    const [a] = await w.pair();
    const c = await claimed(a);
    for (const stmt of [
      sql`select * from claim_verification_job(1, 60)`,
      sql`select * from record_verification_read(${c.job}::uuid, ${c.token}::uuid, '[]'::jsonb, 'NOT_FOUND', 'item_not_found', null, 'reported', null)`,
      sql`select verification_give_up(${c.job}::uuid)`,
    ]) {
      await expectDbError(
        withOrg(pgx.app, a.org, (tx) => queryRows(tx, stmt)),
        /permission denied/,
      );
    }
    // the worker's login cannot call the helper either (it inherits only the app's grants, and the
    // helper is granted to nobody: ADR-015 §2.2).
    await expectDbError(
      queryRows(pgx.worker, sql`select verification_give_up(${c.job}::uuid)`),
      /permission denied/,
    );
    expect((await w.verification(c.id))?.["state"]).toBe("reading");
  });

  it("fencing: a token of another job, a lease that ran out, a second record and a reclaimed job's old token write nothing", async () => {
    const [a] = await w.pair();
    const one = await claimed(a);
    const two = await claimed(a);
    // job one with job two's token, and a made-up token.
    for (const token of [two.token, "00000000-0000-4000-8000-000000000000"])
      await expectDbError(record(one.job, token, [pass()], "VERIFIED", null), /not a live claim/);
    // the lease ran out: even the right token writes nothing.
    await w.expire(one.id);
    await expectDbError(record(one.job, one.token, [pass()], "VERIFIED", null), /not a live claim/);
    expect(await count("verification_checks", one.id)).toBe(0);
    // a new claim has a new token; the old holder, the late worker, still writes nothing.
    const again = (await w.claim()).find((r) => r.verification_id === one.id);
    expect(again?.claim_token).not.toBe(one.token);
    expect(again?.claims).toBe(2);
    await expectDbError(record(one.job, one.token, [pass()], "VERIFIED", null), /not a live claim/);
    expect(await count("verification_checks", one.id)).toBe(0);
    // the new holder writes, once; a second call, even with the right token, is refused.
    await record(one.job, again?.claim_token ?? "", [pass()], "VERIFIED", null);
    await expectDbError(
      record(one.job, again?.claim_token ?? "", [pass()], "VERIFIED", null),
      /not a live claim/,
    );
    expect(await count("verification_checks", one.id)).toBe(1);
    expect((await w.rows("verification_events", one.id)).map((e) => e["type"])).toEqual([
      "verify_only.created",
      "verify_only.completed",
    ]);
  });

  it("rule 6 at the function: VERIFIED needs reads of this job and every one a pass, and a refused call keeps nothing", async () => {
    const [a] = await w.pair();
    const bad: [string, unknown[]][] = [
      ["no reads", []],
      [
        "a failed read among passes",
        [pass(), { ...pass("title"), result: "fail", code: "title_mismatch" }],
      ],
      ["an unknown read", [{ ...pass("title"), result: "unknown", code: "read_timeout" }]],
      ["a result in capitals", [{ ...pass(), result: "PASS" }]],
    ];
    for (const [name, reads] of bad) {
      const c = await claimed(a);
      await expectDbError(record(c.job, c.token, reads, "VERIFIED", null), /./).catch(
        (e: unknown) => {
          throw new Error(`${name}: ${String(e)}`);
        },
      );
      // nothing is half written: no check, the job still claimed, the verification still reading.
      expect(await count("verification_checks", c.id), name).toBe(0);
      expect((await w.rows("verification_jobs", c.id))[0]?.["status"], name).toBe("claimed");
      expect((await w.verification(c.id))?.["state"], name).toBe("reading");
      expect(await count("verification_events", c.id), name).toBe(1);
    }
    // a verdict outside the five, a VERIFIED with a code, a MISMATCH with no `failed`.
    for (const [verdict, code] of [
      ["verified", null],
      ["PASSED", null],
      ["VERIFIED", "ok"],
      ["MISMATCH", "title_mismatch"],
      ["NOT_FOUND", null],
    ] as const) {
      const c = await claimed(a);
      await expectDbError(record(c.job, c.token, [pass()], verdict, code), /./);
      expect(await count("verification_checks", c.id), verdict).toBe(0);
      expect((await w.verification(c.id))?.["state"], verdict).toBe("reading");
    }
    // the shape of the reads: too many, not an array, no name, evidence that is not an object.
    const c = await claimed(a);
    await expectDbError(
      record(
        c.job,
        c.token,
        Array.from({ length: 33 }, (_, i) => pass(`c${String(i)}`)),
        "NOT_FOUND",
        "item_not_found",
      ),
      /at most 32/,
    );
    await expectDbError(
      queryRows(
        pgx.worker,
        sql`select * from record_verification_read(${c.job}::uuid, ${c.token}::uuid, '{"a":1}'::jsonb, 'NOT_FOUND', 'item_not_found', null, 'reported', null)`,
      ),
      /array of at most 32/,
    );
    await expectDbError(
      record(c.job, c.token, [{ ...pass(), check: null }], "NOT_FOUND", "item_not_found"),
      /./,
    );
    await expectDbError(
      record(c.job, c.token, [{ ...pass(), evidence: [1] }], "NOT_FOUND", "item_not_found"),
      /./,
    );
    await expectDbError(
      record(c.job, c.token, [{ ...pass(), evidence: null }], "NOT_FOUND", "item_not_found"),
      /./,
    );
    await expectDbError(
      record(c.job, c.token, [pass(), pass()], "NOT_FOUND", "item_not_found"),
      /one row per check/,
    );
    expect(await count("verification_checks", c.id)).toBe(0);
    // and a read that is good is stored: the same call as the ones above with the right shape.
    await record(c.job, c.token, [pass()], "VERIFIED", null);
    expect((await w.verification(c.id))?.["verdict"]).toBe("VERIFIED");
  });

  it("a duplicate is only what the caller could read: another agent's, another account's, another provider's and another org's VERIFIED are none", async () => {
    const [a, b] = await w.pair();
    const [agent2] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into action_agents (id, org_id, name) values (gen_random_uuid(), ${a.org}::uuid, 'second') returning id`,
    );
    const key2 = await w.key(a, { agent: agent2?.id ?? "" });
    const approver = await w.person(a, "approver");
    const verified = async (t: Org, over: Parameters<typeof w.create>[1], key = "page-1") => {
      const c = await claimed(t, over);
      const [r] = await record(c.job, c.token, [pass()], "VERIFIED", null, { objectKey: key });
      return { id: c.id, dup: r?.duplicate_of ?? null };
    };
    const original = await verified(a, {});
    expect(original.dup).toBeNull();
    // another org, same object key: no link either way.
    expect((await verified(b, {})).dup).toBeNull();
    // another agent of the same org: it cannot learn of the first agent's verification.
    const byOther = await verified(a, { agent: agent2?.id ?? "", key: key2 });
    expect(byOther.dup).toBeNull();
    // a person of the org sees the whole org's: the earliest.
    const byPerson = await verified(a, { agent: null, key: null, user: approver });
    expect(byPerson.dup).toBe(original.id);
    // the first agent again: its own earlier one.
    expect((await verified(a, {})).dup).toBe(original.id);
    // a different object key, another provider, another account: none.
    expect((await verified(a, {}, "page-2")).dup).toBeNull();
    // no account at all (the same provider and key in two orgs): the org is what keeps them apart.
    const nb = await verified(b, { account: null }, "no-account-key");
    const na = await verified(
      a,
      { agent: null, key: null, user: approver, account: null },
      "no-account-key",
    );
    expect(nb.dup).toBeNull();
    expect(na.dup).toBeNull();
    // one live account per org and provider: a revoked account is not another account of the object.
    expect((await verified(a, { provider: "slack", account: a.slack })).dup).toBeNull();
    // the link is a row of the same org, always.
    const rows = await queryRows<{ org_id: string; dorg: string }>(
      pgx.admin,
      sql`select v.org_id, d.org_id as dorg from verifications v join verifications d on d.id = v.duplicate_of`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.dorg).toBe(r.org_id);
  });

  it("the caller's content never leaves the row: not in an event, not after the verdict, not after a give-up (§3.5)", async () => {
    const [a] = await w.pair();
    const secret = "Launch notes";
    const c = await claimed(a);
    expect(JSON.stringify(await w.rows("verification_events", c.id))).not.toContain(secret);
    await record(c.job, c.token, [pass()], "NOT_FOUND", "page_not_found", { objectKey: "o-1" });
    expect(await w.verification(c.id)).toMatchObject({ payload: null, object_key: "o-1" });
    expect(JSON.stringify(await w.rows("verification_events", c.id))).not.toContain(secret);
    // a job that lost its lease five times ends UNVERIFIABLE read_failed, and the payload is gone.
    const lost = await w.create(a);
    for (let i = 0; i < 5; i++) {
      const got = (await w.claim()).find((r) => r.verification_id === lost.id);
      expect(got?.claims).toBe(i + 1);
      await w.expire(lost.id);
    }
    expect((await w.claim()).filter((r) => r.verification_id === lost.id)).toHaveLength(0);
    expect(await w.verification(lost.id)).toMatchObject({
      state: "done",
      verdict: "UNVERIFIABLE",
      code: "read_failed",
      payload: null,
    });
    expect(await count("verification_checks", lost.id)).toBe(0);
    expect(JSON.stringify(await w.rows("verification_events", lost.id))).not.toContain(secret);
    // after the verdict nothing is claimable and no later call changes the row.
    expect(
      (await w.rows("verification_jobs", lost.id)).every((j) => j["status"] !== "queued"),
    ).toBe(true);
  });

  it("the object key is written once, with the verdict, by nobody else", async () => {
    const [a] = await w.pair();
    const c = await claimed(a);
    // not by the tenant's role, not on a reading row, not by the owner on a reading row.
    await expectDbError(
      withOrg(pgx.app, a.org, (tx) =>
        queryRows(tx, sql`update verifications set object_key = 'x' where id = ${c.id}::uuid`),
      ),
      /permission denied|row-level|written/,
    );
    await expectDbError(
      queryRows(pgx.admin, sql`update verifications set object_key = 'x' where id = ${c.id}::uuid`),
      /written once, with the verdict/,
    );
    await record(c.job, c.token, [pass()], "VERIFIED", null, { objectKey: "o-1" });
    for (const to of ["o-2", null])
      await expectDbError(
        queryRows(
          pgx.admin,
          sql`update verifications set object_key = ${to} where id = ${c.id}::uuid`,
        ),
        /written once, with the verdict|append-only|final|written once/,
      );
    // a new row cannot be born with one.
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`insert into verifications (id, org_id, agent_id, api_key_id, type, provider, account_id, object_id, since, tier, wait,
              external, idempotency_key, request_sha256, expected_sha256, payload, state, object_key, created_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${a.agent}::uuid, ${a.keys[0]}::uuid, 'notion.create_page', 'notion',
              ${a.notion}::uuid, 'o', now(), 'lite', 'sync', '{}', 'k-born', ${"a".repeat(64)}, ${H2}, '{}', 'reading', 'o-3', now())`,
      ),
      /written with the verdict/,
    );
    // an object key is a printable-ASCII token of bounded size.
    const d = await claimed(a);
    for (const key of ["has space", "new\nline", "\u00e9", "x".repeat(2000)])
      await expectDbError(
        record(d.job, d.token, [pass()], "VERIFIED", null, { objectKey: key }),
        /verifications_object_key/,
      );
    expect((await w.verification(d.id))?.["state"]).toBe("reading");
  });

  it("the verdict, code and failed check follow the closed table; a VERIFIED needs evidence and its payload (§3.3, §3.5, rule 6)", async () => {
    const [a] = await w.pair();
    const refused: [string, string | null, string | null, string | null, unknown[]][] = [
      // verdict, code, failed, matched_by, reads
      ["MISMATCH", "title", null, "reported", [pass()]],
      ["MISMATCH", "title", "status", "reported", [pass()]],
      ["MISMATCH", "page_not_found", "page_not_found", "reported", [pass()]],
      ["NOT_FOUND", "title", "title", "reported", [pass()]],
      ["NOT_FOUND", "item_not_found", "item_not_found", "reported", [pass()]],
      ["PENDING", "page_not_found", null, "reported", [pass()]],
      ["PENDING", "pending", "pending", "reported", [pass()]],
      ["UNVERIFIABLE", null, null, "reported", [pass()]],
      ["VERIFIED", null, "title", "reported", [pass()]],
      ["VERIFIED", null, null, null, [pass()]],
      ["VERIFIED", null, null, "reported", [{ ...pass(), evidence: {} }]],
      ["MISMATCH", "TITLE", "TITLE", "reported", [pass()]],
      ["MISMATCH", "title; drop table verifications", null, "reported", [pass()]],
    ];
    for (const [verdict, code, failed, matchedBy, reads] of refused) {
      const c = await claimed(a);
      await expectDbError(
        queryRows(
          pgx.worker,
          sql`select * from record_verification_read(${c.job}::uuid, ${c.token}::uuid, ${JSON.stringify(reads)}::jsonb,
                ${verdict}, ${code}, ${failed}, ${matchedBy}, null)`,
        ),
        /./,
      ).catch((e: unknown) => {
        throw new Error(`${verdict}/${String(code)}/${String(failed)}/${matchedBy}: ${String(e)}`);
      });
      expect((await w.verification(c.id))?.["state"], verdict).toBe("reading");
      expect(await count("verification_checks", c.id), verdict).toBe(0);
    }
    // a VERIFIED whose payload was erased is never a pass: payload_gone.
    const gone = await claimed(a);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update verifications set payload = null where id = ${gone.id}::uuid`);
    });
    await expectDbError(record(gone.job, gone.token, [pass()], "VERIFIED", null), /./);
    expect((await w.verification(gone.id))?.["state"]).toBe("reading");
    // the good ones of each row are accepted.
    for (const [verdict, code, failed] of [
      ["MISMATCH", "title", "title"],
      ["NOT_FOUND", "item_not_found", null],
      ["PENDING", "not_published", null],
      ["VERIFIED", null, null],
    ] as const) {
      const c = await claimed(a);
      const reads =
        verdict === "MISMATCH" ? [{ ...pass("title"), result: "fail", code: "title" }] : [pass()];
      await record(c.job, c.token, reads, verdict, code, failed === null ? {} : { failed });
      expect((await w.verification(c.id))?.["verdict"], verdict).toBe(verdict);
    }
  });
});

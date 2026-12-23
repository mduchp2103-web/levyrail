// REAL POSTGRES: the verify-only tables of migration 0151 (ADR-032 §3.9). Two tenants (A, B),
// each with its own site, agent, user, keys and Notion account. Rows are written as the owner, as
// the verification functions will be; the tenant role only reads.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, actionAgents, apiKeys, withOrg } from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const H = "a".repeat(64);

describePg("verifications and verification_events (0151, real Postgres)", () => {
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
    for (const name of [`VfA${k}`, `VfB${k}`]) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      out.push({ ...t, notion: await account(t, "notion"), slack: await account(t, "slack") });
    }
    return [out[0] as Org, out[1] as Org];
  };
  /** A new verification of `t` by its agent's first key, as the owner writes it. */
  const insert = async (t: Org, over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const v: Record<string, unknown> = {
      org_id: t.org,
      agent_id: t.agent,
      api_key_id: t.keys[0],
      created_by_user_id: null,
      type: "notion.create_page",
      provider: "notion",
      account_id: t.notion,
      object_id: "obj-1",
      since: "2026-12-23T09:00:00.000Z",
      tier: "lite",
      wait: "sync",
      external: { source: "n8n" },
      idempotency_key: `k-${id}`,
      request_sha256: H,
      expected_sha256: H,
      payload: { title: "Launch notes" },
      state: "reading",
      rechecks_of: null,
      ...over,
    };
    await queryRows(
      pgx.admin,
      sql`insert into verifications (id, org_id, agent_id, api_key_id, created_by_user_id, type, provider,
            account_id, object_id, since, tier, wait, external, idempotency_key, request_sha256,
            expected_sha256, payload, state, verdict, code, decided_at, rechecks_of, failed, matched_by, created_at)
          values (${id}::uuid, ${v["org_id"]}::uuid, ${v["agent_id"]}::uuid, ${v["api_key_id"]}::uuid,
            ${v["created_by_user_id"]}::uuid, ${v["type"]}, ${v["provider"]}, ${v["account_id"]}::uuid,
            ${v["object_id"]}, ${v["since"]}::timestamptz, ${v["tier"]}, ${v["wait"]},
            ${v["external"] === null ? null : JSON.stringify(v["external"])}::jsonb, ${v["idempotency_key"]},
            ${v["request_sha256"]}, ${v["expected_sha256"]},
            ${v["payload"] === null ? null : JSON.stringify(v["payload"])}::jsonb, ${v["state"]},
            ${(v["verdict"] as string | undefined) ?? null}, ${(v["code"] as string | undefined) ?? null},
            ${(v["decided_at"] as string | undefined) ?? null}::timestamptz, ${v["rechecks_of"]}::uuid,
            ${(v["failed"] as string | undefined) ?? null}, ${(v["matched_by"] as string | undefined) ?? null},
            '2000-01-01Z')`,
    );
    return id;
  };
  const done = (id: string, verdict = "VERIFIED", code: string | null = null, extra = sql``) =>
    queryRows(
      pgx.admin,
      sql`update verifications set state = 'done', verdict = ${verdict}, code = ${code},
            decided_at = '2000-01-01Z', payload = null ${extra} where id = ${id}::uuid`,
    );
  const row = async (id: string) =>
    (
      await queryRows<{
        state: string;
        verdict: string | null;
        payload: unknown;
        external: unknown;
        created_at: Date;
        decided_at: Date | null;
      }>(
        pgx.admin,
        sql`select state, verdict, payload, external, created_at, decided_at from verifications where id = ${id}::uuid`,
      )
    )[0];
  const event = (t: Org, id: string, type = "verify_only.created") =>
    queryRows(
      pgx.admin,
      sql`insert into verification_events (id, org_id, verification_id, type, data, occurred_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, ${type}, '{}'::jsonb, '2000-01-01Z')`,
    );

  it("each org reads only its own rows; the tenant role writes nothing", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await insert(a), await insert(b)];
    await event(a, va);
    await event(b, vb);
    for (const [t, mine, theirs] of [
      [a, va, vb],
      [b, vb, va],
    ] as const) {
      const seen = await withOrg(app, t.org, (tx) =>
        queryRows<{ id: string }>(tx, sql`select id from verifications`),
      );
      expect(seen.map((r) => r.id)).toEqual([mine]);
      const evs = await withOrg(app, t.org, (tx) =>
        queryRows<{ v: string }>(tx, sql`select verification_id as v from verification_events`),
      );
      expect(evs.map((r) => r.v)).toEqual([mine]);
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          tx.execute(sql`update verifications set payload = null where id = ${mine}::uuid`),
        ),
        /permission denied/,
      );
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          tx.execute(
            sql`insert into verification_events (id, org_id, verification_id, type, data, occurred_at)
                values (gen_random_uuid(), ${t.org}::uuid, ${mine}::uuid, 'verify_only.created', '{}', now())`,
          ),
        ),
        /permission denied/,
      );
      expect(seen.map((r) => r.id)).not.toContain(theirs);
    }
    // Even a grant and a policy given by mistake do not let a non-owner write: the guard refuses.
    for (const [table, write] of [
      ["verifications", sql`update verifications set payload = null where id = ${va}::uuid`],
      [
        "verification_events",
        sql`insert into verification_events (id, org_id, verification_id, type, data, occurred_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${va}::uuid, 'verify_only.created', '{}', now())`,
      ],
    ] as const) {
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql.raw(`grant select, insert, update on ${table} to levyrail_app`));
          await tx.execute(
            sql.raw(
              `create policy mistake on ${table} to levyrail_app using (true) with check (true)`,
            ),
          );
          await tx.execute(sql`set local role levyrail_app`);
          await tx.execute(write);
        }),
        /written by the verification functions only/,
      );
    }
    await expectDbError(queryRows(pgx.admin, sql`truncate verifications cascade`), /never deleted/);
    await expectDbError(queryRows(pgx.admin, sql`truncate verification_events`), /append-only/);
  });

  it("a new row is reading, on the database clock, with the org's own agent, key, user and account", async () => {
    const [a, b] = await pair();
    const id = await insert(a);
    const r = await row(id);
    expect(r?.state).toBe("reading");
    expect(new Date(String(r?.created_at)).getUTCFullYear()).toBeGreaterThan(2000);
    await expectDbError(insert(a, { account_id: b.notion }), /cross|org/i);
    await expectDbError(insert(a, { account_id: a.slack }), /cross|org/i);
    await expectDbError(insert(a, { agent_id: b.agent, api_key_id: b.keys[0] }), /cross|org/i);
    await expectDbError(insert(a, { api_key_id: b.keys[0] }), /cross|org/i);
    await expectDbError(
      insert(a, { agent_id: null, api_key_id: null, created_by_user_id: b.user }),
      /cross|org/i,
    );
    await expectDbError(
      insert(a, { state: "done", verdict: "VERIFIED", code: null, decided_at: "2000-01-01Z" }),
      /reading, with no verdict/,
    );
    // A person's session (no key), and a key with a user, are callers; nobody at all is not.
    const person = { agent_id: null, api_key_id: null, created_by_user_id: a.user };
    await insert(a, { ...person, idempotency_key: `user:${a.user}:p1` });
    await expectDbError(
      insert(a, { ...person, idempotency_key: `user:${a.user}:p1` }),
      /verifications_person_key/,
    );
    await expectDbError(insert(a, { ...person, idempotency_key: "plain" }), /user:<user id>:<key>/);
    await expectDbError(
      insert(a, { ...person, idempotency_key: `user:${b.user}:p2` }),
      /user:<user id>:<key>/,
    );
    // The key is the caller's own: not an agent's key in a person's row, nor another agent's key.
    await expectDbError(
      insert(a, { ...person, api_key_id: a.keys[0], idempotency_key: `user:${a.user}:p3` }),
      /not the caller's/,
    );
    const [other] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: a.org, name: "second" })
      .returning({ id: actionAgents.id });
    const otherAgent = other?.id ?? "";
    await expectDbError(insert(a, { agent_id: otherAgent }), /not the caller's/);
    const [sandboxKey] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: a.org,
        prefix: `lr_test_${(0xf0000000 + n).toString(16)}`,
        secretHash: hex(`verifications-sandbox:${String(n)}`),
        scopes: ["actions:write"],
        agentId: a.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    await expectDbError(insert(a, { api_key_id: sandboxKey?.id }), /not the caller's/);
    await expectDbError(
      insert(a, { agent_id: null, api_key_id: null, created_by_user_id: null }),
      /verifications_caller/,
    );
    await expectDbError(
      insert(a, { idempotency_key: null, request_sha256: null }),
      /verifications_request/,
    );
    // One key, one verification, per agent: another agent of the same org may use it.
    await insert(a, { idempotency_key: "same" });
    await expectDbError(insert(a, { idempotency_key: "same" }), /verifications_agent_key/);
    const [otherKey] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: a.org,
        prefix: `lr_test_${(0xe0000000 + n).toString(16)}`,
        secretHash: hex(`verifications-other:${String(n)}`),
        scopes: ["actions:write"],
        agentId: otherAgent,
      })
      .returning({ id: apiKeys.id });
    await insert(a, { agent_id: otherAgent, api_key_id: otherKey?.id, idempotency_key: "same" });
    await insert(b, { idempotency_key: "same" });
    // A reading row holds no verdict field; the shape bounds hold.
    await expectDbError(insert(a, { failed: "title" }), /verifications_verdict/);
    await expectDbError(insert(a, { matched_by: "search" }), /verifications_verdict/);
    await expectDbError(insert(a, { object_id: "x".repeat(513) }), /verifications_shape/);
    await expectDbError(insert(a, { object_id: "" }), /verifications_shape/);
  });

  it("the verdict is written once; after it, only payload may be cleared; nothing is deleted", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const id = await insert(t);
      const bare = await insert(t);
      await expectDbError(done(bare, "MISMATCH", "fail"), /verifications_verdict/);
      await expectDbError(
        done(bare, "VERIFIED", null, sql`, failed = 'title'`),
        /verifications_verdict/,
      );
      // VERIFIED has no code and no failed check; every other verdict has a code; an
      // UNVERIFIABLE may name the check that failed (an object older than since).
      await expectDbError(done(bare, "VERIFIED", "pass"), /verifications_verdict/);
      await expectDbError(done(bare, "UNVERIFIABLE", null), /verifications_verdict/);
      await done(bare, "UNVERIFIABLE", "object_older_than_token", sql`, failed = 'age'`);
      await done(id, "MISMATCH", "fail", sql`, failed = 'title'`);
      const r = await row(id);
      expect(r).toMatchObject({ state: "done", verdict: "MISMATCH", payload: null });
      expect(new Date(String(r?.decided_at)).getUTCFullYear()).toBeGreaterThan(2000);
      await expectDbError(
        queryRows(
          pgx.admin,
          sql`update verifications set verdict = 'VERIFIED', code = null, failed = null where id = ${id}::uuid`,
        ),
        /written once/,
      );
      await expectDbError(
        queryRows(
          pgx.admin,
          sql`update verifications set state = 'reading', verdict = null, code = null, failed = null, decided_at = null where id = ${id}::uuid`,
        ),
        /written once/,
      );
      await expectDbError(
        queryRows(
          pgx.admin,
          sql`update verifications set object_id = 'other' where id = ${id}::uuid`,
        ),
        /only the verdict/,
      );
      await expectDbError(
        queryRows(pgx.admin, sql`update verifications set external = '{}' where id = ${id}::uuid`),
        /only the verdict/,
      );
      await expectDbError(
        queryRows(pgx.admin, sql`delete from verifications where id = ${id}::uuid`),
        /never deleted/,
      );
      // A done row keeps its payload until its last re-check, then clears it, and only clears it.
      const kept = await insert(t);
      await queryRows(
        pgx.admin,
        sql`update verifications set state = 'done', verdict = 'PENDING', code = 'pending', decided_at = now() where id = ${kept}::uuid`,
      );
      await expectDbError(
        queryRows(
          pgx.admin,
          sql`update verifications set payload = '{"title":"x"}' where id = ${kept}::uuid`,
        ),
        /only the verdict/,
      );
      await queryRows(
        pgx.admin,
        sql`update verifications set payload = null where id = ${kept}::uuid`,
      );
      expect((await row(kept))?.payload).toBeNull();
    }
  });

  it("a re-check repeats a done verification of the same org, claim and caller", async () => {
    const [a, b] = await pair();
    const first = await insert(a, { tier: "full" });
    const recheck = {
      idempotency_key: null,
      request_sha256: null,
      rechecks_of: first,
      tier: "full",
    };
    await expectDbError(insert(a, recheck), /re-check repeats/);
    await done(first);
    await expectDbError(insert(a, { ...recheck, object_id: "obj-2" }), /re-check repeats/);
    await expectDbError(insert(a, { ...recheck, api_key_id: a.keys[1] }), /re-check repeats/);
    await expectDbError(
      insert(b, { ...recheck, account_id: b.notion }),
      /cross|org|re-check repeats/i,
    );
    await expectDbError(
      insert(a, { ...recheck, idempotency_key: "k", request_sha256: H }),
      /verifications_request/,
    );
    await expectDbError(insert(a, { ...recheck, tier: "lite" }), /re-check repeats/);
    const again = await insert(a, recheck);
    expect((await row(again))?.state).toBe("reading");
    // §3.7: re-checks link to the first verification, never to a re-check; a lite one has none.
    const lite = await insert(a);
    await done(lite);
    await expectDbError(insert(a, { ...recheck, rechecks_of: lite }), /re-check repeats/);
    const second = await insert(a, recheck);
    await done(second);
    await expectDbError(insert(a, { ...recheck, rechecks_of: second }), /re-check repeats/);
    // duplicate_of: an earlier VERIFIED verification of the same org, outside the re-check chain.
    const other = await insert(b);
    await done(other);
    await expectDbError(
      done(again, "VERIFIED", null, sql`, duplicate_of = ${other}::uuid`),
      /cross|org|outside the re-check chain/i,
    );
    const mism = await insert(a);
    await expectDbError(
      done(mism, "MISMATCH", "fail", sql`, failed = 'title', duplicate_of = ${lite}::uuid`),
      /verifications_verdict/,
    );
    const open = await insert(a);
    for (const target of [first, second, open]) {
      await expectDbError(
        done(again, "VERIFIED", null, sql`, duplicate_of = ${target}::uuid`),
        /outside the re-check chain/,
      );
    }
    await done(again, "VERIFIED", null, sql`, duplicate_of = ${lite}::uuid`);
  });

  it("events are append-only, of a verification of the same org, on the database clock", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await insert(a), await insert(b)];
    await event(a, va);
    await expectDbError(event(a, vb), /cross|org/i);
    await expectDbError(event(a, va, "verify_only.deleted"), /verification_events_type_known/);
    const [e] = await queryRows<{ at: Date }>(
      pgx.admin,
      sql`select occurred_at as at from verification_events where verification_id = ${va}::uuid`,
    );
    expect(new Date(String(e?.at)).getUTCFullYear()).toBeGreaterThan(2000);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verification_events set data = '{"x":1}' where verification_id = ${va}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`delete from verification_events where verification_id = ${va}::uuid`,
      ),
      /append-only/,
    );
  });

  it("an erasure tombstones payload and external, keeps the verdict, and the other org keeps its content", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await insert(a), await insert(b)];
    const da = await insert(a, { tier: "full" });
    await done(da);
    // The erasure's own pass (erasure_apply, as erase_account runs it), then the hold row
    // erase_account marks (triggers off: its guard is the erasure's), read by the write gate (0064).
    const [person] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into people (id, email) values (gen_random_uuid(), ${`gone-${a.org}@example.test`}) returning id`,
    );
    const [counts] = await queryRows<{ c: Record<string, number> }>(
      pgx.admin,
      sql`select erasure_apply(${person?.id ?? ""}::uuid, array[${a.org}]::uuid[], 'op', 'asked', '{}'::jsonb) as c`,
    );
    expect(counts?.c["verifications_redacted"]).toBe(2);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into erasure_holds (org_id, erased) values (${a.org}::uuid, true)
            on conflict (org_id) do update set erased = true`,
      );
    });
    expect(await row(va)).toMatchObject({
      state: "reading",
      payload: { erased: true },
      external: { erased: true },
    });
    expect(await row(da)).toMatchObject({
      verdict: "VERIFIED",
      payload: null,
      external: { erased: true },
    });
    expect(await row(vb)).toMatchObject({
      payload: { title: "Launch notes" },
      external: { source: "n8n" },
    });
    // The erasure branch is only for an erased org, and only writes the tombstone.
    for (const [id, value] of [
      [vb, '{"erased":true}'],
      [va, '{"title":"back"}'],
    ] as const) {
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`set local levyrail.erasure = 'on'`);
          await tx.execute(
            sql`update verifications set payload = ${value}::jsonb where id = ${id}::uuid`,
          );
        }),
        /only the verdict/,
      );
    }
    // A row written after the erasure (a re-check) holds no content either.
    const recheck = await insert(a, {
      idempotency_key: null,
      request_sha256: null,
      rechecks_of: da,
      tier: "full",
    });
    expect(await row(recheck)).toMatchObject({
      payload: { erased: true },
      external: { erased: true },
    });
  });
});

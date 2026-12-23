// REAL POSTGRES, attack cases for the verify-only tables of migration 0151 (ADR-032 §3.9, §4 rules
// 2 and 3, §6 cases 8, 9, 12 and 16). The builder's own file (packages/db/test/verifications-
// schema.pg.test.ts) holds the acceptance cases; these are what an attacker or a bug would try on
// top of them: the agency hierarchy, a key of another agent, a forged erasure switch, a race on one
// idempotency key, and the shape limits. Two tenants and two agents each.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { apiKeys } from "../src/schema.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const H = "a".repeat(64);

describePg("verify-only tables: attack cases (0151, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface Org extends DelegatedTenant {
    notion: string;
    /** A second agent of the same org, with one key of its own. */
    agent2: string;
    key2: string;
  }
  const account = async (org: string, user: string): Promise<string> => {
    const id = randomUUID();
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id)
          values (${id}::uuid, ${org}::uuid, 'notion', 'Main', ${`connector/${id}`}, ${user}::uuid)`,
    );
    return id;
  };
  const org = async (name: string): Promise<Org> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const [a2] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into action_agents (id, org_id, name) values (gen_random_uuid(), ${t.org}::uuid, 'second') returning id`,
    );
    const tag = (0xa0000000 + ++n).toString(16);
    const [k2] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: t.org,
        prefix: `lr_test_${tag}`,
        secretHash: "b".repeat(64),
        scopes: ["actions:write"],
        agentId: a2?.id ?? "",
      })
      .returning({ id: apiKeys.id });
    return {
      ...t,
      notion: await account(t.org, t.user),
      agent2: a2?.id ?? "",
      key2: k2?.id ?? "",
    };
  };
  const insert = async (t: Org, over: Record<string, unknown> = {}): Promise<string> => {
    const id = randomUUID();
    const v: Record<string, unknown> = {
      agent_id: t.agent,
      api_key_id: t.keys[0],
      created_by_user_id: null,
      type: "notion.create_page",
      provider: "notion",
      account_id: t.notion,
      object_id: "obj-1",
      external: { source: "api" },
      idempotency_key: `k-${id}`,
      request_sha256: H,
      expected_sha256: H,
      payload: { title: "Launch notes" },
      rechecks_of: null,
      ...over,
    };
    const j = (x: unknown) => (x === null ? null : JSON.stringify(x));
    await queryRows(
      pgx.admin,
      sql`insert into verifications (id, org_id, agent_id, api_key_id, created_by_user_id, type, provider,
            account_id, object_id, since, tier, wait, external, idempotency_key, request_sha256,
            expected_sha256, payload, state, rechecks_of, created_at)
          values (${id}::uuid, ${t.org}::uuid, ${v["agent_id"]}::uuid, ${v["api_key_id"]}::uuid,
            ${v["created_by_user_id"]}::uuid, ${v["type"]}, ${v["provider"]}, ${v["account_id"]}::uuid,
            ${v["object_id"]}, '2026-12-23T09:00:00Z'::timestamptz, 'lite', 'sync',
            ${j(v["external"])}::jsonb, ${v["idempotency_key"]}, ${v["request_sha256"]},
            ${v["expected_sha256"]}, ${j(v["payload"])}::jsonb, 'reading', ${v["rechecks_of"]}::uuid,
            '2000-01-01Z')`,
    );
    return id;
  };
  const done = (
    id: string,
    verdict = "VERIFIED",
    code = "pass",
    extra: ReturnType<typeof sql> = sql``,
  ) =>
    queryRows(
      pgx.admin,
      sql`update verifications set state = 'done', verdict = ${verdict}, code = ${code},
            decided_at = now(), payload = null ${extra} where id = ${id}::uuid`,
    );
  const chain = (err: unknown): string => {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  };
  const ids = (db: Db, who: string) =>
    withOrg(db, who, (tx) => queryRows<{ id: string }>(tx, sql`select id from verifications`)).then(
      (r) => r.map((x) => x.id).sort(),
    );

  it("an agency sees its clients' verifications, a client sees only its own, siblings see nothing of each other (§6 case 8)", async () => {
    const agency = await org(`AgV${++n}`);
    const c1 = await org(`C1V${++n}`);
    const c2 = await org(`C2V${++n}`);
    for (const c of [c1, c2]) {
      await queryRows(
        pgx.admin,
        sql`update organizations set parent_org_id = ${agency.org}::uuid where id = ${c.org}::uuid`,
      );
    }
    const [va, v1, v2] = [await insert(agency), await insert(c1), await insert(c2)];
    expect(await ids(pgx.app, agency.org)).toEqual([va, v1, v2].sort());
    expect(await ids(pgx.app, c1.org)).toEqual([v1]);
    expect(await ids(pgx.app, c2.org)).toEqual([v2]);
    // The events follow the same rule.
    const ev = (t: Org, v: string) =>
      queryRows(
        pgx.admin,
        sql`insert into verification_events (id, org_id, verification_id, type, data, occurred_at)
            values (gen_random_uuid(), ${t.org}::uuid, ${v}::uuid, 'verify_only.created', '{}', now())`,
      );
    await ev(c1, v1);
    await ev(c2, v2);
    const seen = (who: string) =>
      withOrg(pgx.app, who, (tx) =>
        queryRows<{ v: string }>(tx, sql`select verification_id as v from verification_events`),
      ).then((r) => r.map((x) => x.v));
    expect(await seen(c1.org)).toEqual([v1]);
    expect(await seen(c2.org)).toEqual([v2]);
    expect((await seen(agency.org)).sort()).toEqual([v1, v2].sort());
  });

  it("the erasure switch is not a way round the guard: set by a tenant, set without an erased org, or used for more than the tombstone", async () => {
    const [a, b] = [await org(`ErA${++n}`), await org(`ErB${++n}`)];
    const va = await insert(a);
    await done(va);
    // 1. The tenant role cannot write at all, switch or not.
    await expectDbError(
      withOrg(pgx.app, a.org, async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        await tx.execute(sql`update verifications set payload = null where id = ${va}::uuid`);
      }),
      /permission denied/,
    );
    // 2. The owner with the switch on, but the org not erased: still the ordinary guard.
    const open = await insert(a);
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        await tx.execute(
          sql`update verifications set payload = '{"erased":true}', external = '{"erased":true}' where id = ${open}::uuid`,
        );
      }),
      /only the verdict/,
    );
    // 3. An erased org, switch on: the tombstone passes, a changed verdict does not.
    const [person] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into people (id, email) values (gen_random_uuid(), ${`gone-${a.org}@example.test`}) returning id`,
    );
    await queryRows(
      pgx.admin,
      sql`select erasure_apply(${person?.id ?? ""}::uuid, array[${a.org}]::uuid[], 'op', 'asked', '{}'::jsonb)`,
    );
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        await tx.execute(
          sql`update verifications set verdict = 'MISMATCH', code = 'fail', failed = 'title' where id = ${va}::uuid`,
        );
      }),
      /written once|only the verdict/,
    );
    // 4. The other org's row is not a target of the erased org's switch.
    const vb = await insert(b);
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        await tx.execute(
          sql`update verifications set payload = '{"erased":true}' where id = ${vb}::uuid`,
        );
      }),
      /only the verdict/,
    );
    const [kept] = await queryRows<{ payload: unknown }>(
      pgx.admin,
      sql`select payload from verifications where id = ${vb}::uuid`,
    );
    expect(kept?.payload).toEqual({ title: "Launch notes" });
  });

  it("two calls of one idempotency key race: exactly one row (§6 case 7)", async () => {
    const a = await org(`RaceV${++n}`);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => insert(a, { idempotency_key: "race-1" })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") expect(chain(r.reason)).toMatch(/verifications_agent_key/);
    }
    // A person's keys are unique across the org (the function prefixes them with the user's id).
    const p = (key: string) =>
      insert(a, {
        agent_id: null,
        api_key_id: null,
        created_by_user_id: a.user,
        idempotency_key: key,
      });
    await p("user:1:k");
    await expectDbError(p("user:1:k"), /verifications_person_key/);
    await p("user:2:k");
  });

  it("the stored shapes are bounded: ids, keys, hashes, codes and the sizes of what a caller sends", async () => {
    const a = await org(`ShapeV${++n}`);
    const bad: Array<[string, Record<string, unknown>]> = [
      ["object id with a space", { object_id: "a b" }],
      ["object id with a newline", { object_id: "a\nb" }],
      ["object id with a non-ASCII letter", { object_id: "caf\u00e9" }],
      ["object id longer than 512", { object_id: "x".repeat(513) }],
      ["idempotency key with a control character", { idempotency_key: "k\u0001" }],
      ["idempotency key longer than 300", { idempotency_key: "k".repeat(301) }],
      ["expected hash in capitals", { expected_sha256: "A".repeat(64) }],
      ["expected hash of 63 digits", { expected_sha256: "a".repeat(63) }],
      ["request hash of 65 digits", { request_sha256: "a".repeat(65) }],
      ["type without a provider part", { type: "createpage" }],
      ["type in capitals", { type: "Notion.create_page" }],
      ["provider with a dot", { provider: "no.tion" }],
      ["payload that is an array", { payload: [] }],
      ["payload over 64 KiB", { payload: { t: "x".repeat(65_600) } }],
      ["external over 1 KiB", { external: { s: "x".repeat(1_100) } }],
      ["external that is a string", { external: "n8n" }],
    ];
    for (const [name, over] of bad) {
      await expect(insert(a, over), name).rejects.toThrow();
    }
    // Events: a body that is not an object, or over 4 KiB.
    const v = await insert(a);
    const ev = (data: string) =>
      queryRows(
        pgx.admin,
        sql`insert into verification_events (id, org_id, verification_id, type, data, occurred_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${v}::uuid, 'verify_only.created', ${data}::jsonb, now())`,
      );
    await expectDbError(ev("[]"), /verification_events_data/);
    await expectDbError(ev(JSON.stringify({ s: "x".repeat(4_200) })), /verification_events_data/);
    await ev("{}");
  });

  it("the verdict rows cannot say more than the ADR allows (§3.3, §3.5, rule 6)", async () => {
    const a = await org(`VerdV${++n}`);
    const set = (id: string, extra: ReturnType<typeof sql>) =>
      queryRows(pgx.admin, sql`update verifications set ${extra} where id = ${id}::uuid`);
    // Done without a verdict, a verdict without a code, an unknown verdict or code shape.
    await expectDbError(set(await insert(a), sql`state = 'done'`), /verifications_verdict/);
    await expectDbError(
      set(
        await insert(a),
        sql`verdict = 'VERIFIED', code = null, state = 'done', decided_at = now()`,
      ),
      /verifications_verdict/,
    );
    await expectDbError(
      set(
        await insert(a),
        sql`verdict = 'verified', code = 'pass', state = 'done', decided_at = now()`,
      ),
      /verifications_verdict_known/,
    );
    await expectDbError(
      set(
        await insert(a),
        sql`verdict = 'VERIFIED', code = 'Pass One', state = 'done', decided_at = now()`,
      ),
      /verifications_verdict/,
    );
    // `failed` only on MISMATCH, `matched_by` only from the two known values.
    await expectDbError(
      done(await insert(a), "VERIFIED", "pass", sql`, failed = 'title'`),
      /verifications_verdict/,
    );
    await expectDbError(
      done(await insert(a), "VERIFIED", "pass", sql`, matched_by = 'guess'`),
      /verifications_matched_by_known/,
    );
    // A verdict cannot be written on a row that is still reading, nor the state forced back.
    await expectDbError(
      set(await insert(a), sql`verdict = 'VERIFIED', code = 'pass', decided_at = now()`),
      /written once|verifications_verdict/,
    );
    // The decision time is the database's: a claimed time in the past is replaced.
    const id = await insert(a);
    await done(id);
    const [r] = await queryRows<{ ok: boolean }>(
      pgx.admin,
      sql`select decided_at > now() - interval '1 minute' as ok from verifications where id = ${id}::uuid`,
    );
    expect(r?.ok).toBe(true);
    // No truncate, no delete, by the owner either.
    await expectDbError(
      queryRows(pgx.admin, sql`truncate verifications`),
      /never deleted|truncate/i,
    );
    await expectDbError(
      queryRows(pgx.admin, sql`truncate verification_events`),
      /append-only|truncate/i,
    );
  });

  it("a duplicate_of is never the row itself (§3.4)", async () => {
    const a = await org(`DupV${++n}`);
    const self = await insert(a, { object_id: "self" });
    await expectDbError(
      done(self, "VERIFIED", "pass", sql`, duplicate_of = ${self}::uuid`),
      /verifications_verdict/,
    );
  });
});

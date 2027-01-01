// REAL POSTGRES, R6PD-2 group 1 (ADR-010 §2.11, #2836): the strings the caller chose are erased too.
// actions, workflows, execution_tokens and verifications .idempotency_key and execution_reports
// .idempotency_key and .external_action_id of an erased org become tombstones; a person's key keeps
// its user:<user id>: prefix; the other org is byte for byte the same; a second run changes nothing;
// each guard refuses what it refused before; a stored key that looks like a tombstone (a chain)
// does not abort the erasure; a row stored after the erasure keeps no key.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { actions, reportExecutionResult, withOrg } from "../src/index.js";
import { T0, hex, workflow } from "./action-fixtures.js";
import { type StartedAction, startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

describePg("R6PD-2: the caller's keys are erased (real Postgres)", () => {
  let pgx: FreshPostgres;
  let A: Org;
  let B: Org;
  let personA = "";
  const started: Record<string, StartedAction> = {};
  let laterA: StartedAction | undefined;
  let chainY = "";
  let chainX = "";

  /** Every caller key of `org`, as rows (table, id, value). */
  const keys = async (org: string) =>
    queryRows<{ t: string; id: string; v: string | null }>(
      pgx.admin,
      sql`select * from (
            select 'actions' as t, id::text as id, idempotency_key as v from actions where org_id = ${org}::uuid
            union all select 'workflows', id::text, idempotency_key from workflows where org_id = ${org}::uuid
            union all select 'execution_tokens', id::text, idempotency_key from execution_tokens where org_id = ${org}::uuid
            union all select 'execution_reports:key', id::text, idempotency_key from execution_reports where org_id = ${org}::uuid
            union all select 'execution_reports:external', id::text, external_action_id from execution_reports where org_id = ${org}::uuid
            union all select 'verifications', id::text, idempotency_key from verifications where org_id = ${org}::uuid
          ) k order by 1, 2`,
    );
  /** The rest of each row of those tables, without the key columns. */
  const rest = async (org: string) =>
    queryRows<{ t: string; r: unknown }>(
      pgx.admin,
      sql`select * from (select 'actions' as t, to_jsonb(a) - 'idempotency_key' as r from actions a where org_id = ${org}::uuid
          union all select 'workflows', to_jsonb(w) - 'idempotency_key' from workflows w where org_id = ${org}::uuid
          union all select 'execution_tokens', to_jsonb(x) - 'idempotency_key' from execution_tokens x where org_id = ${org}::uuid
          union all select 'execution_reports', to_jsonb(r) - 'idempotency_key' - 'external_action_id' - 'usage_result' from execution_reports r where org_id = ${org}::uuid
          union all select 'verifications', to_jsonb(v) - 'idempotency_key' - 'object_id' - 'object_key' from verifications v where org_id = ${org}::uuid
          ) x order by x.t, x.r::text`,
    );
  /** A new pending action of `t` with the key the caller chose. */
  const bareAction = async (t: Org, key: string) => {
    const [a] = await withOrg(pgx.app, t.org, (tx) =>
      tx
        .insert(actions)
        .values({
          orgId: t.org,
          type: "http.request",
          agentId: t.agent,
          apiKeyId: t.keys[0],
          idempotencyKey: key,
          fingerprint: hex(key),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${key}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning({ id: actions.id }),
    );
    return a?.id ?? "";
  };
  const eraseMarker = async (org: string) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [org]);
      await c.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         select $1::uuid, now(), r.id from r`,
        [org, "ef".repeat(32)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  /** What erase_account does for the keys: the guarded tables first, then the catalog. */
  const redact = async (org: string) => {
    const k = await queryRows<{ tbl: string; rows: string }>(
      pgx.admin,
      sql`select tbl, rows from erasure_redact_keys(${org}::uuid) order by tbl`,
    );
    const c = await queryRows<{ tbl: string; rows: string }>(
      pgx.admin,
      sql`select tbl, rows from erasure_redact(${org}::uuid) order by tbl`,
    );
    return { k, c };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    const w = verificationWorld(pgx, "R6pd");
    [A, B] = await w.pair();
    for (const t of [A, B]) {
      await workflow(pgx.app, t, `wf-order-1234-${t.org}`);
      const s = await startDelegated(pgx.app, t, t.keys[0]);
      started[t.org] = s;
      await withOrg(pgx.app, t.org, (tx) =>
        reportExecutionResult(tx, {
          actionId: s.action,
          tokenId: s.tokenId,
          tokenHash: s.tokenHash,
          apiKeyId: s.key,
          outcome: "succeeded",
          externalActionId: "refund for jane@example.com",
          cost: { state: "unknown" },
          idempotencyKey: `report-${t.org}`,
          fingerprint: hex(`body:${s.action}`),
        }),
      );
      await w.create(t, { idem: `agent-key-${t.org}` });
    }
    // An action of A started before the erasure, reported after it.
    laterA = await startDelegated(pgx.app, A, A.keys[0]);
    // A person's verification of A: its key is stored as user:<user id>:<key>.
    personA = await w.person(A, "owner");
    const personKey = await w.key(A, { user: personA });
    await w.create(A, { agent: null, user: personA, key: personKey, idem: `user:${personA}:mine` });
    // An agent's verification key that only looks like a person's does not keep the uuid.
    await w.create(A, { idem: `user:${randomUUID()}:customer-name` });
    // A chain: X (newer) holds what Y's tombstone will be.
    chainY = await bareAction(A, `chain-y-${randomUUID()}`);
    chainX = await bareAction(A, `erased:${chainY}`);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("A's keys become tombstones (no user:<uuid>: kept outside actions), everything else of A and all of B unchanged", async () => {
    const bKeys = await keys(B.org);
    const bRest = await rest(B.org);
    const aRest = await rest(A.org);
    const before = await keys(A.org);
    expect(before.filter((k) => k.v !== null).length).toBeGreaterThanOrEqual(9);
    await eraseMarker(A.org);
    const { k } = await redact(A.org);
    expect(Object.fromEntries(k.map((r) => [r.tbl, Number(r.rows)]))).toMatchObject({ early: 1 });
    const after = await keys(A.org);
    for (const x of after) {
      if (before.find((b) => b.t === x.t && b.id === x.id)?.v === null) {
        expect(x.v, x.t).toBeNull();
        continue;
      }
      expect(x.v, x.t).toBe(`erased:${x.id}`);
    }
    expect(after.find((x) => x.id === chainX)?.v).toBe(`erased:${chainX}`);
    expect(after.find((x) => x.id === chainY)?.v).toBe(`erased:${chainY}`);
    expect(await rest(A.org)).toEqual(aRest);
    expect(await keys(B.org)).toEqual(bKeys);
    expect(await rest(B.org)).toEqual(bRest);
  });

  it("a second run changes nothing", async () => {
    const { k, c } = await redact(A.org);
    expect(k.every((r) => r.rows === "0")).toBe(true);
    expect(c.every((r) => r.rows === "0")).toBe(true);
  });

  it("each guard refuses the same change without the setting, and for an org with no marker", async () => {
    const s = started[B.org];
    if (s === undefined) throw new Error("no action");
    for (const org of [A.org, B.org]) {
      const id = org === B.org ? s.action : chainY;
      await expectDbError(
        queryRows(
          pgx.admin,
          sql`update actions set idempotency_key = 'erased:' || id::text || 'x' where id = ${id}::uuid`,
        ),
        /state changes only through action_events/,
      );
    }
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update execution_tokens set idempotency_key = 'erased:' || id::text where org_id = ${B.org}::uuid`,
      ),
      /only gains redeemed_at or revoked_at/,
    );
    // B has no marker: even with the setting, nothing passes.
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local levyrail.erasure = 'on'`);
        await tx.execute(
          sql`update verifications set idempotency_key = 'erased:' || id::text where org_id = ${B.org}::uuid`,
        );
      }),
      /only the verdict/,
    );
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local levyrail.erasure = 'on'`);
        await tx.execute(
          sql`update actions set idempotency_key = 'erased:' || id::text where org_id = ${B.org}::uuid`,
        );
      }),
      /state changes only through action_events/,
    );
  });

  it("after the erasure: a new report keeps no key or external id; a new workflow or token is refused", async () => {
    const s = await startDelegated(pgx.app, B, B.keys[0]);
    expect(s.action).not.toBe("");
    // A's key was revoked by an erasure in production; here only the write guard is under test.
    const [y] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from execution_tokens where org_id = ${A.org}::uuid limit 1`,
    );
    expect(y).toBeDefined();
    const a = laterA;
    if (a === undefined) throw new Error("no action");
    await withOrg(pgx.app, A.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: a.action,
        tokenId: a.tokenId,
        tokenHash: a.tokenHash,
        apiKeyId: a.key,
        outcome: "succeeded",
        externalActionId: "second refund for jane@example.com",
        cost: { state: "unknown" },
        idempotencyKey: `late-report-${A.org}`,
        fingerprint: hex(`late:${a.action}`),
      }),
    );
    const late = await queryRows<{ id: string; k: string; x: string | null }>(
      pgx.admin,
      sql`select id::text, idempotency_key as k, external_action_id as x from execution_reports
          where org_id = ${A.org}::uuid and reported_at > (select erased_at from org_content_erasures where org_id = ${A.org}::uuid)`,
    );
    expect(late).toHaveLength(1);
    for (const r of late)
      expect([r.k, r.x]).toEqual([`erased:${r.id}`, r.x === null ? null : `erased:${r.id}`]);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`insert into workflows (id, org_id, agent_id, idempotency_key, fingerprint, site_id, draft_id)
            select gen_random_uuid(), org_id, agent_id, 'wf-after', fingerprint, site_id, draft_id
              from workflows where org_id = ${A.org}::uuid limit 1`,
      ),
      /content_erased/,
    );
    await expectDbError(startDelegated(pgx.app, A, A.keys[0]), /content_erased/);
  });

  it("an org erased before the migration: its keys are redacted by the backfill pass", async () => {
    // The migration's DO block runs erasure_redact_keys then erasure_redact for every marked org;
    // the same two calls on a freshly marked org are what it does.
    const s = started[B.org];
    if (s === undefined) throw new Error("no action");
    await eraseMarker(B.org);
    await redact(B.org);
    const left = (await keys(B.org)).filter((k) => k.v !== null && !k.v.includes("erased:"));
    expect(left).toEqual([]);
  });
  it("kind key keeps exactly a person's user:<user id>: prefix (an action proposed by a person, an undo)", async () => {
    const id = randomUUID();
    const rows = await queryRows<{ a: string; b: string; c: string }>(
      pgx.admin,
      sql`select erasure_tombstone('key', to_jsonb(${`user:${personA}:mine`}::text), ${id}) #>> '{}' as a,
                 erasure_tombstone('key', to_jsonb('order-1234'::text), ${id}) #>> '{}' as b,
                 erasure_tombstone('key', to_jsonb(${`user:${personA.toUpperCase()}:x`}::text), ${id}) #>> '{}' as c`,
    );
    expect(rows).toEqual([
      { a: `user:${personA}:erased:${id}`, b: `erased:${id}`, c: `erased:${id}` },
    ]);
  });
});

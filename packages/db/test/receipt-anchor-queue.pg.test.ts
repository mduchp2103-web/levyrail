// REAL POSTGRES: migration 0121 (ADR-023 PR 3a-i, §5.3, §6 and the schema-level parts of §9 item
// 5). The anchor transactions, the anchor states and the anchor job queue: global tables that no
// runtime role reads or writes, before their owner functions exist (rows are written here as the
// tables' owner). Tenants A and B, a site each, only to show that no tenant session reaches them.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const ROLES = ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker", "public"];
const TABLES = ["receipt_anchor_attempts", "receipt_anchor_events", "receipt_anchor_jobs"];
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");

describePg("receipt anchor attempts, events and queue (0121, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let day = 0;

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /**
   * A batch id. The batches table and the foreign keys to it come in 0122: once it exists the id
   * is a real batch (a past UTC day, as the owner writes it), before that any id.
   */
  const batch = async () => {
    const r = await q<{ ok: boolean }>(
      "select to_regclass('public.receipt_anchor_batches') is not null as ok",
    );
    if (r.rows[0]?.ok !== true) return randomUUID();
    day += 1;
    const b = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date - 1, $1::date::timestamp at time zone 'UTC', 16, $2, j.id
         from j returning id`,
      [new Date(Date.UTC(2024, 0, 1 + day)).toISOString().slice(0, 10), randomBytes(32)],
    );
    return b.rows[0]?.id ?? "";
  };
  const attempt = (b: string, over: Record<string, unknown> = {}) => {
    const v: Record<string, unknown> = {
      chain: BASE,
      attempt: 1,
      from_address: `0x${hex(20)}`,
      raw_tx: randomBytes(120),
      tx_id: `0x${hex(32)}`,
      nonce: 0,
      made_by: "worker",
      ...over,
    };
    const cols = Object.keys(v);
    return q<{ id: string; recorded_at: Date }>(
      `insert into receipt_anchor_attempts (id, batch_id, ${cols.join(", ")})
       values (gen_random_uuid(), $1, ${cols.map((_, i) => `$${String(i + 2)}`).join(", ")})
       returning id, recorded_at`,
      [b, ...Object.values(v)],
    );
  };
  const event = (b: string, over: Record<string, unknown>) => {
    const v: Record<string, unknown> = {
      chain: null,
      seq: 1,
      state: "built",
      made_by: "worker",
      ...over,
    };
    const cols = Object.keys(v);
    return q(
      `insert into receipt_anchor_events (id, batch_id, ${cols.join(", ")})
       values (gen_random_uuid(), $1, ${cols.map((_, i) => `$${String(i + 2)}`).join(", ")})`,
      [b, ...Object.values(v)],
    );
  };
  /** Runs `f` as `role` in a transaction that is rolled back. */
  const asRole = async (role: string, f: (c: pg.PoolClient) => Promise<unknown>) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(`set local role ${role}`);
      await f(c);
    } finally {
      await c.query("rollback");
      c.release();
    }
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
    }
    expect(ten.A.site).not.toBe(ten.B.site);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("grants: no role holds any privilege on the three tables; RLS is on with no policy", async () => {
    const rows = await queryRows<{ who: string; t: string; p: string }>(
      pgx.admin,
      sql`select r.name as who, t.name as t, p.name as p
            from unnest(${`{${ROLES.join(",")}}`}::text[]) r(name)
           cross join unnest(${`{${TABLES.join(",")}}`}::text[]) t(name)
           cross join unnest(${`{${PRIVILEGES.join(",")}}`}::text[]) p(name)
           where has_table_privilege(r.name, format('public.%I', t.name), p.name)
              or (p.name in ('INSERT', 'UPDATE', 'REFERENCES')
                  and has_any_column_privilege(r.name, format('public.%I', t.name), p.name))
           order by 1, 2, 3`,
    );
    expect(rows).toEqual([]);
    const rls = await queryRows<{ t: string; on: boolean }>(
      pgx.admin,
      sql`select relname::text as t, relrowsecurity as on from pg_class
           where relname = any(${`{${TABLES.join(",")}}`}::text[]) order by 1`,
    );
    expect(rls).toEqual(TABLES.map((t) => ({ t, on: true })));
    const policies = await queryRows<{ name: string }>(
      pgx.admin,
      sql`select policyname::text as name from pg_policies
           where tablename = any(${`{${TABLES.join(",")}}`}::text[])`,
    );
    expect(policies).toEqual([]);
  });

  it("grants, by trying: no runtime role reads or writes any of them, in a tenant context or none", async () => {
    const b = await batch();
    for (const role of ["levyrail_app", "levyrail_worker", "levyrail_auth", "levyrail_ops"])
      for (const t of TABLES)
        for (const stmt of [
          `select 1 from ${t}`,
          `update ${t} set id = id`,
          `delete from ${t}`,
          `truncate ${t}`,
        ])
          await asRole(role, (c) => expectDbError(c.query(stmt), /permission denied/));
    for (const role of ["levyrail_app", "levyrail_worker"]) {
      await asRole(role, (c) =>
        expectDbError(
          c.query(
            `insert into receipt_anchor_jobs (id, kind, batch_id, chain, run_after)
             values (gen_random_uuid(), 'anchor_send', $1, $2, now())`,
            [b, BASE],
          ),
          /permission denied/,
        ),
      );
    }
    for (const k of ["A", "B"] as const)
      for (const t of TABLES)
        await expectDbError(
          withOrg(app, ten[k].org, (tx) => tx.execute(sql.raw(`select 1 from ${t}`))),
          /permission denied/,
        );
  });

  it("only the owner inserts attempts and events: a role given INSERT is still refused by the guard", async () => {
    const b = await batch();
    for (const [table, values] of [
      [
        "receipt_anchor_events",
        `(id, batch_id, seq, state, made_by) values (gen_random_uuid(), '${b}', 1, 'built', 'worker')`,
      ],
      [
        "receipt_anchor_attempts",
        `(id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
         values (gen_random_uuid(), '${b}', '${BASE}', 1, '0x${hex(20)}', '\\x01', '0x${hex(32)}', 0, 'worker')`,
      ],
    ] as const) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query(`grant insert on ${table} to levyrail_worker`);
        await c.query("set local role levyrail_worker");
        await expectDbError(c.query(`insert into ${table} ${values}`), /owner functions only/);
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
  });

  it("append-only: events refuse update, delete and truncate, attempts truncate, even for the owner", async () => {
    const b = await batch();
    await event(b, {});
    for (const stmt of [
      `update receipt_anchor_events set seq = seq where batch_id = '${b}'`,
      `delete from receipt_anchor_events where batch_id = '${b}'`,
      "truncate receipt_anchor_events",
      "truncate receipt_anchor_attempts",
    ])
      await expectDbError(q(stmt), /append-only/);
  });

  it("attempts: per-chain shape, tx_id unique, recorded unsent; sent_at and fee_paid set once each, nothing else", async () => {
    const b = await batch();
    await expectDbError(attempt(b, { chain: "eip155:1" }), /chain_known/);
    await expectDbError(attempt(b, { nonce: null }), /by_chain/);
    await expectDbError(attempt(b, { from_address: `0x${hex(20).toUpperCase()}` }), /by_chain/);
    await expectDbError(attempt(b, { last_valid_block_height: 5 }), /by_chain/);
    await expectDbError(
      attempt(b, { chain: SOLANA, from_address: b58(44), tx_id: b58(88), nonce: null }),
      /by_chain/,
    );
    await expectDbError(attempt(b, { made_by: " " }), /made_by/);
    await expectDbError(attempt(b, { sent_at: new Date() }), /recorded before it is sent/);
    await expectDbError(attempt(b, { fee_paid: 1 }), /recorded before it is sent/);
    await expectDbError(attempt(b, { attempt: 0 }), /receipt_anchor_attempts_attempt/);
    const sol = await attempt(b, {
      chain: SOLANA,
      from_address: b58(44),
      tx_id: b58(88),
      nonce: null,
      recent_blockhash: b58(44),
      last_valid_block_height: "300000000000",
    });
    const txId = `0x${hex(32)}`;
    const base = await attempt(b, { tx_id: txId, recorded_at: "2000-01-01T00:00:00Z" });
    await expectDbError(attempt(b, { tx_id: txId, attempt: 2 }), /tx_id_key/);
    await expectDbError(attempt(b, { attempt: 1 }), /attempt_key/);
    const id = base.rows[0]?.id ?? "";
    // recorded_at is the time of the insert.
    expect(Date.now() - (base.rows[0]?.recorded_at.getTime() ?? 0)).toBeLessThan(60_000);
    const row = async () =>
      (
        await q<{ sent_at: Date | null; fee_paid: string | null; ok: boolean }>(
          "select sent_at, fee_paid, sent_at >= recorded_at as ok from receipt_anchor_attempts where id = $1",
          [id],
        )
      ).rows[0];
    // Setting nothing is allowed; sent_at takes the time of the update, not the value given.
    await q("update receipt_anchor_attempts set sent_at = sent_at where id = $1", [id]);
    await q("update receipt_anchor_attempts set sent_at = '2100-01-01' where id = $1", [id]);
    const sent = await row();
    expect(sent?.ok).toBe(true);
    expect(Date.now() - (sent?.sent_at?.getTime() ?? 0)).toBeLessThan(60_000);
    await expectDbError(
      q("update receipt_anchor_attempts set sent_at = now() + interval '1 hour' where id = $1", [
        id,
      ]),
      /each once from null/,
    );
    await expectDbError(
      q("update receipt_anchor_attempts set sent_at = null where id = $1", [id]),
      /each once from null/,
    );
    await q("update receipt_anchor_attempts set fee_paid = 21000000000000 where id = $1", [id]);
    expect((await row())?.fee_paid).toBe("21000000000000");
    await q("update receipt_anchor_attempts set fee_paid = 21000000000000 where id = $1", [id]);
    for (const set of [
      "fee_paid = 1",
      "fee_paid = null",
      "raw_tx = raw_tx || '\\x00'::bytea",
      "nonce = 1",
      "made_by = 'someone'",
      "recorded_at = recorded_at - interval '1 day'",
    ])
      await expectDbError(
        q(`update receipt_anchor_attempts set ${set} where id = $1`, [id]),
        /each once from null/,
      );
    await expectDbError(
      q("delete from receipt_anchor_attempts where id = $1", [id]),
      /append-only/,
    );
    // A fee is never negative; the Solana attempt's sent_at and fee_paid are its own.
    const solId = sol.rows[0]?.id ?? "";
    await expectDbError(
      q("update receipt_anchor_attempts set fee_paid = -1 where id = $1", [solId]),
      /fee_paid/,
    );
    await q("update receipt_anchor_attempts set fee_paid = 5000, sent_at = now() where id = $1", [solId]); // prettier-ignore
    expect((await row())?.fee_paid).toBe("21000000000000");
  });

  it("events: built has no chain, the others one; evidence only and always with anchored; known reasons", async () => {
    const b = await batch();
    await expectDbError(event(b, { chain: BASE }), /receipt_anchor_events_built/);
    await expectDbError(event(b, { reason: "fee_cap" }), /receipt_anchor_events_built/);
    await expectDbError(event(b, { state: "pending" }), /receipt_anchor_events_built/);
    await expectDbError(event(b, { state: "done", chain: BASE }), /state_known/);
    await expectDbError(event(b, { state: "pending", chain: "eip155:1" }), /chain_known/);
    await expectDbError(
      event(b, { state: "pending", chain: BASE, reason: "because" }),
      /reason_known/,
    );
    await expectDbError(event(b, { state: "anchored", chain: BASE }), /events_evidence/);
    await expectDbError(
      event(b, { state: "pending", chain: BASE, evidence: { block: 1 } }),
      /events_evidence/,
    );
    await expectDbError(
      event(b, { state: "anchored", chain: BASE, evidence: JSON.stringify([1]) }),
      /events_evidence/,
    );
    await expectDbError(event(b, { seq: 0 }), /receipt_anchor_events_seq/);
    await event(b, { recorded_at: "2000-01-01T00:00:00Z" });
    await event(b, { seq: 2, state: "pending", chain: BASE, reason: "insufficient_funds" });
    await event(b, { seq: 3, state: "anchored", chain: BASE, evidence: { block: 1, sources: ["a", "b"] } }); // prettier-ignore
    await event(b, { seq: 4, state: "unknown", chain: SOLANA, made_by: "an operator" });
    await expectDbError(event(b, { seq: 4, state: "pending", chain: SOLANA }), /seq_key/);
    const first = await q<{ fresh: boolean }>(
      "select recorded_at > now() - interval '1 minute' as fresh from receipt_anchor_events where batch_id = $1 and seq = 1",
      [b],
    );
    expect(first.rows[0]?.fresh).toBe(true);
  });

  it("the anchor queue: build has no key, send and check have one; one queued job per (batch, chain) and one queued build", async () => {
    const b = await batch();
    const add = (kind: string, batchId: string | null, chain: string | null, status = "queued") =>
      q(
        `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token)
         values (gen_random_uuid(), $1, $2, $3, $4, now(),
                 case when $4 = 'claimed' then now() + interval '1 minute' end,
                 case when $4 = 'claimed' then gen_random_uuid() end)`,
        [kind, batchId, chain, status],
      );
    await expectDbError(add("anchor_build", b, null), /receipt_anchor_jobs_key/);
    await expectDbError(add("anchor_send", b, null), /receipt_anchor_jobs_key/);
    await expectDbError(add("anchor_check", null, BASE), /receipt_anchor_jobs_key/);
    await expectDbError(add("receipt_sign", b, BASE), /kind_known/);
    await expectDbError(add("anchor_send", b, "eip155:1"), /chain_known/);
    await expectDbError(
      q(
        `insert into receipt_anchor_jobs (id, kind, status, run_after) values (gen_random_uuid(), 'anchor_build', 'claimed', now())`,
      ),
      /receipt_anchor_jobs_lease/,
    );
    await add("anchor_build", null, null);
    await expectDbError(add("anchor_build", null, null), /one_queued_build/);
    await add("anchor_build", null, null, "claimed");
    await add("anchor_send", b, BASE);
    await expectDbError(add("anchor_check", b, BASE), /receipt_anchor_jobs_one_queued/);
    await add("anchor_send", b, SOLANA);
    await add("anchor_send", b, BASE, "claimed");
    await add("anchor_check", b, BASE, "done");
  });
});

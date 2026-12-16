// REAL POSTGRES: migration 0122 (ADR-023 PR 3a, §6 and the schema-level parts of §9 item 5). The
// anchoring tables before their owner functions exist: rows are written here as the tables' owner.
// Tenants A and B, each with its own site, action and signatures.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const ROLES = ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker", "public"];
const TABLES = [
  "receipt_anchor_attempts",
  "receipt_anchor_batches",
  "receipt_anchor_events",
  "receipt_anchor_jobs",
  "receipt_anchor_leaves",
];
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");

describePg("receipt anchoring schema (0122, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant & { action: string; person: string }>;
  let kid = "";
  let version = 0;
  let day = 0;

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** A signature row as the owner writes it. */
  const sign = async (k: "A" | "B") =>
    (
      await q<{ id: string }>(
        `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
           payload_sha256, signature, basis_event_seq, basis_report_count)
         values (gen_random_uuid(), $1, $2, $3, $4, $5, sha256($5), $6, 1, 0) returning id`,
        [
          ten[k].org,
          ten[k].action,
          ++version,
          kid,
          Buffer.from(`{"n":${version}}`),
          randomBytes(64),
        ],
      )
    ).rows[0]?.id ?? "";
  const job = async (
    kind = "anchor_build",
    batch: string | null = null,
    chain: string | null = null,
  ) =>
    (
      await q<{ id: string }>(
        `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
         values (gen_random_uuid(), $1, $2, $3, 'done', now()) returning id`,
        [kind, batch, chain],
      )
    ).rows[0]?.id ?? "";
  /** A batch for a new past day: cut at midnight UTC, period the day before. */
  const batch = async (treeSize = 16) => {
    day += 1;
    const cut = new Date(Date.UTC(2026, 0, 1 + day));
    const period = new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10);
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       values (gen_random_uuid(), $1, $2, $3, $4, $5) returning id`,
      [period, cut, treeSize, randomBytes(32), await job()],
    );
    return r.rows[0]?.id ?? "";
  };
  const leaf = (
    v: { org: string; signature: string; action: string; batch: string },
    over: { leafIndex?: number; path?: Buffer } = {},
  ) =>
    q<{ id: string }>(
      `insert into receipt_anchor_leaves (id, org_id, signature_id, action_id, batch_id, leaf_index,
         leaf_hash, salt, path)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [
        v.org,
        v.signature,
        v.action,
        v.batch,
        over.leafIndex ?? 0,
        randomBytes(32),
        randomBytes(32),
        over.path ?? randomBytes(128),
      ],
    );
  const leafOf = async (k: "A" | "B", b: string, leafIndex: number) =>
    leaf(
      { org: ten[k].org, signature: await sign(k), action: ten[k].action, batch: b },
      { leafIndex },
    );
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
  const leavesOf = (org: string) =>
    q<{ n: string }>("select count(*) as n from receipt_anchor_leaves where org_id = $1", [
      org,
    ]).then((r) => Number(r.rows[0]?.n ?? "0"));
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
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const w = await withOrg(app, org, (tx) => workflow(tx, t, "w"));
      const a = await withOrg(app, org, (tx) => action(tx, t, w, `anchor-${k}`));
      const p = await q<{ id: string }>(
        `with p as (insert into people (id, email) values (gen_random_uuid(), $2) returning id)
         insert into users (id, org_id, display_name, person_id)
         select gen_random_uuid(), $1, 'owner', p.id from p returning person_id as id`,
        [org, `owner@${k.toLowerCase()}.example`],
      );
      ten[k] = { ...t, action: a.id, person: p.rows[0]?.id ?? "" };
    }
    expect(ten.A.site).not.toBe(ten.B.site);
    const { publicKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
    await q("select add_receipt_signing_key($1, $2, 'https://api.anchor.example')", [kid, raw]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("grants: levyrail_app (and the worker through it) reads the batches and its leaves; nothing else, for no role", async () => {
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
    expect(rows).toEqual([
      { who: "levyrail_app", t: "receipt_anchor_batches", p: "SELECT" },
      { who: "levyrail_app", t: "receipt_anchor_leaves", p: "SELECT" },
      { who: "levyrail_worker", t: "receipt_anchor_batches", p: "SELECT" },
      { who: "levyrail_worker", t: "receipt_anchor_leaves", p: "SELECT" },
    ]);
    const rls = await queryRows<{ t: string; on: boolean }>(
      pgx.admin,
      sql`select relname::text as t, relrowsecurity as on from pg_class
           where relname = any(${`{${TABLES.join(",")}}`}::text[]) order by 1`,
    );
    expect(rls).toEqual(TABLES.map((t) => ({ t, on: true })));
    const policies = await queryRows<{
      t: string;
      name: string;
      cmd: string;
      roles: string;
      qual: string;
    }>(
      pgx.admin,
      sql`select tablename::text as t, policyname::text as name, cmd, roles::text as roles, qual
            from pg_policies where tablename like 'receipt_anchor_%' order by 1, 2`,
    );
    expect(policies).toEqual([
      {
        t: "receipt_anchor_batches",
        name: "receipt_anchor_batches_read",
        cmd: "SELECT",
        roles: "{levyrail_app}",
        qual: "true",
      },
      {
        t: "receipt_anchor_leaves",
        name: "receipt_anchor_leaves_read",
        cmd: "SELECT",
        roles: "{levyrail_app}",
        qual: "app_org_visible(org_id)",
      },
    ]);
  });

  it("grants, by trying: no runtime role writes any table or reads the attempts, events or jobs", async () => {
    const b = await batch();
    for (const role of ["levyrail_app", "levyrail_worker", "levyrail_auth", "levyrail_ops"]) {
      for (const t of ["receipt_anchor_attempts", "receipt_anchor_events", "receipt_anchor_jobs"])
        await asRole(role, (c) =>
          expectDbError(c.query(`select 1 from ${t}`), /permission denied/),
        );
      for (const stmt of [
        `insert into receipt_anchor_jobs (id, kind, run_after) values (gen_random_uuid(), 'anchor_build', now())`,
        `update receipt_anchor_batches set tree_size = 32 where id = '${b}'`,
        `delete from receipt_anchor_batches where id = '${b}'`,
        `delete from receipt_anchor_leaves`,
        `update receipt_anchor_attempts set sent_at = now()`,
        `truncate receipt_anchor_events`,
      ])
        await asRole(role, (c) => expectDbError(c.query(stmt), /permission denied/));
    }
    await asRole("levyrail_auth", (c) =>
      expectDbError(c.query("select 1 from receipt_anchor_batches"), /permission denied/),
    );
    // The app reads the batch in any tenant context, and with none.
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ id: string }>(
          tx,
          sql`select id from receipt_anchor_batches where id = ${b}::uuid`,
        ),
      );
      expect(seen).toEqual([{ id: b }]);
    }
  });

  it("only the owner inserts: a role given INSERT is still refused by the guard", async () => {
    const b = await batch();
    const s = await sign("A");
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(
        "grant insert on receipt_anchor_batches, receipt_anchor_leaves, receipt_anchor_events to levyrail_app",
      );
      await c.query("set local role levyrail_app");
      await c.query("select set_config('app.org_id', $1, true)", [ten.A.org]);
      await c.query("savepoint s");
      await expectDbError(
        c.query(
          `insert into receipt_anchor_leaves (id, org_id, signature_id, action_id, batch_id, leaf_index, leaf_hash, salt, path)
           values (gen_random_uuid(), $1, $2, $3, $4, 0, $5, $5, $6)`,
          [ten.A.org, s, ten.A.action, b, randomBytes(32), randomBytes(128)],
        ),
        /owner functions only/,
      );
      await c.query("rollback to savepoint s");
      await expectDbError(
        c.query(
          `insert into receipt_anchor_events (id, batch_id, seq, state, made_by)
           values (gen_random_uuid(), $1, 1, 'built', 'worker')`,
          [b],
        ),
        /owner functions only/,
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("tenant isolation: each org reads only its own leaves; no context reads none", async () => {
    const b = await batch();
    await leafOf("A", b, 0);
    await leafOf("A", b, 1);
    await leafOf("B", b, 2);
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ org_id: string }>(
          tx,
          sql`select org_id from receipt_anchor_leaves where batch_id = ${b}::uuid`,
        ),
      );
      expect(rows.length).toBe(k === "A" ? 2 : 1);
      expect(rows.every((r) => r.org_id === ten[k].org)).toBe(true);
    }
    const none = await pgx.app.transaction((tx) =>
      queryRows(tx, sql`select 1 from receipt_anchor_leaves`),
    );
    expect(none).toEqual([]);
  });

  it("same tenant: a leaf must name its signature's org and action", async () => {
    const b = await batch();
    const sa = await sign("A");
    const sb = await sign("B");
    // A's org with B's signature and action, A's org and action with B's signature.
    await expectDbError(
      leaf({ org: ten.A.org, signature: sb, action: ten.B.action, batch: b }),
      /another organization|signature's org and action/,
    );
    await expectDbError(
      leaf({ org: ten.A.org, signature: sb, action: ten.A.action, batch: b }),
      /another organization|signature's org and action/,
    );
    // A's signature, but the action of another org.
    await expectDbError(
      leaf({ org: ten.A.org, signature: sa, action: ten.B.action, batch: b }),
      /another organization|signature's org and action/,
    );
    // A signature that does not exist.
    await expectDbError(
      leaf({ org: ten.A.org, signature: randomUUID(), action: ten.A.action, batch: b }),
      /another organization|signature's org and action/,
    );
    // A second action of A: same org, but not the signature's action.
    const w = await withOrg(app, ten.A.org, (tx) => workflow(tx, ten.A, "w2"));
    const other = await withOrg(app, ten.A.org, (tx) => action(tx, ten.A, w, "anchor-A2"));
    await expectDbError(
      leaf({ org: ten.A.org, signature: sa, action: other.id, batch: b }),
      /signature's org and action/,
    );
    await leaf({ org: ten.A.org, signature: sa, action: ten.A.action, batch: b });
    // One leaf per signature.
    await expectDbError(
      leaf({ org: ten.A.org, signature: sa, action: ten.A.action, batch: b }, { leafIndex: 1 }),
      /receipt_anchor_leaves_signature_key/,
    );
  });

  it("tree_size is a power of two from 16 to 2^21; root 32 bytes; cut_at a UTC midnight and period the day before", async () => {
    const insert = (size: number, cut: string, period: string, root = randomBytes(32)) =>
      job().then((j) =>
        q(
          `insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
           values (gen_random_uuid(), $1, $2, $3, $4, $5)`,
          [period, cut, size, root, j],
        ),
      );
    for (const size of [8, 24, 48, 4_194_304, 0, -16])
      await expectDbError(
        insert(size, "2025-05-02T00:00:00Z", "2025-05-01"),
        /receipt_anchor_batches_tree_size/,
      );
    await expectDbError(
      insert(16, "2025-05-02T00:00:00Z", "2025-05-01", randomBytes(31)),
      /root_length/,
    );
    await expectDbError(
      insert(16, "2025-05-02T00:00:01Z", "2025-05-01"),
      /receipt_anchor_batches_cut/,
    );
    await expectDbError(insert(16, "2025-05-02T00:00:00+02:00", "2025-05-01"), /receipt_anchor_batches_cut/); // prettier-ignore
    await expectDbError(
      insert(16, "2025-05-02T00:00:00Z", "2025-05-02"),
      /receipt_anchor_batches_cut/,
    );
    await insert(16, "2025-05-02T00:00:00Z", "2025-05-01");
    await insert(2_097_152, "2025-05-03T00:00:00Z", "2025-05-02");
    await expectDbError(insert(32, "2025-05-03T00:00:00Z", "2025-05-02"), /period_key/);
    // build_job_id names an anchor_build job.
    const send = await job("anchor_send", await batch(), BASE);
    await expectDbError(
      q(
        `insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
         values (gen_random_uuid(), '2025-06-01', '2025-06-02T00:00:00Z', 16, $1, $2)`,
        [randomBytes(32), send],
      ),
      /not an anchor_build job/,
    );
    // built_at is the time of the insert, whatever the writer passes.
    const r = await q<{ ok: boolean }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id, built_at)
       select gen_random_uuid(), '2025-07-01', '2025-07-02T00:00:00Z', 16, $1, j.id, '2000-01-01' from j
       returning built_at = statement_timestamp() as ok`,
      [randomBytes(32)],
    );
    expect(r.rows[0]?.ok).toBe(true);
  });

  it("a leaf's path is 32 × log2(tree_size) bytes and its index is below tree_size", async () => {
    const small = await batch(16);
    const big = await batch(64);
    const at = async (b: string, leafIndex: number, bytes: number) =>
      leaf(
        { org: ten.A.org, signature: await sign("A"), action: ten.A.action, batch: b },
        { leafIndex, path: randomBytes(bytes) },
      );
    await expectDbError(at(small, 0, 96), /path_length|32 × log2/);
    await expectDbError(at(small, 0, 160), /32 × log2/);
    await expectDbError(at(small, 0, 130), /path_length|32 × log2/);
    await expectDbError(at(big, 0, 128), /32 × log2/);
    await expectDbError(at(small, 16, 128), /below its batch's tree_size/);
    await expectDbError(at(small, -1, 128), /leaf_index/);
    await at(small, 15, 128);
    await at(big, 63, 192);
    await expectDbError(at(big, 63, 192), /batch_index_key/);
  });

  it("append-only: batches, leaves and events refuse update, delete and truncate, even for the owner", async () => {
    const b = await batch();
    await leafOf("B", b, 0);
    await event(b, {});
    for (const stmt of [
      `update receipt_anchor_batches set root = root where id = '${b}'`,
      `delete from receipt_anchor_batches where id = '${b}'`,
      "truncate receipt_anchor_batches cascade",
      `update receipt_anchor_leaves set leaf_index = leaf_index where batch_id = '${b}'`,
      `delete from receipt_anchor_leaves where batch_id = '${b}'`,
      "truncate receipt_anchor_leaves",
      `update receipt_anchor_events set seq = seq where batch_id = '${b}'`,
      `delete from receipt_anchor_events where batch_id = '${b}'`,
      "truncate receipt_anchor_events",
      "truncate receipt_anchor_attempts",
    ])
      await expectDbError(q(stmt), /append-only/);
    // The erasure switch alone does not open the delete of a leaf: its org must be erased.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('levyrail.erasure', 'on', true)");
      await expectDbError(
        c.query("delete from receipt_anchor_leaves where batch_id = $1", [b]),
        /append-only/,
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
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

  it("erasure deletes A's leaves and their salts before A's signatures; the batch and B's leaves stay", async () => {
    const b = await batch();
    await leafOf("A", b, 0);
    await leafOf("A", b, 5);
    await leafOf("B", b, 7);
    await event(b, {});
    const aBefore = await leavesOf(ten.A.org);
    const bBefore = await leavesOf(ten.B.org);
    expect(aBefore).toBeGreaterThan(2);
    const salts = await q<{ salt: Buffer }>(
      "select salt from receipt_anchor_leaves where org_id = $1",
      [ten.A.org],
    );
    await q("select lock_account($1::uuid, 'operator one', 'erasure request')", [ten.A.org]);
    const out = await q<{ class: string; rows: string }>(
      "select class, rows from erase_account($1::uuid, 'operator one', 'request', false)",
      [ten.A.person],
    );
    const counts = Object.fromEntries(out.rows.map((x) => [x.class, Number(x.rows)]));
    expect(counts.receipt_anchor_leaves_deleted).toBe(aBefore);
    expect(counts.receipt_signatures_deleted).toBeGreaterThanOrEqual(aBefore);
    expect(await leavesOf(ten.A.org)).toBe(0);
    expect(await leavesOf(ten.B.org)).toBe(bBefore);
    const left = await q<{ n: string }>(
      "select count(*) as n from receipt_anchor_leaves where salt = any($1::bytea[])",
      [salts.rows.map((r) => r.salt)],
    );
    expect(left.rows[0]?.n).toBe("0");
    const kept = await q<{ n: string }>(
      `select (select count(*) from receipt_anchor_batches where id = $1)
            + (select count(*) from receipt_anchor_events where batch_id = $1) as n`,
      [b],
    );
    expect(kept.rows[0]?.n).toBe("2");
    // B still reads its leaves; A reads none.
    const seen = await withOrg(app, ten.B.org, (tx) =>
      queryRows(tx, sql`select 1 from receipt_anchor_leaves`),
    );
    expect(seen.length).toBe(bBefore);
  });

  it("the erasure guard is the last insert trigger of the leaves", async () => {
    const triggers = await queryRows<{ name: string }>(
      pgx.admin,
      sql`select tgname::text as name from pg_trigger
           where tgrelid = 'receipt_anchor_leaves'::regclass and not tgisinternal
             and tgtype & 2 > 0 and tgtype & 4 > 0 order by 1`,
    );
    expect(triggers.map((t) => t.name)).toEqual([
      "receipt_anchor_leaves_0_writer",
      "receipt_anchor_leaves_proof",
      "receipt_anchor_leaves_same_org",
      "zz_erasure_guard",
    ]);
  });
});

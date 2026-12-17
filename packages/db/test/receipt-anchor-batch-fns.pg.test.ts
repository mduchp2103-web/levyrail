// REAL POSTGRES: migration 0126 (ADR-023 PR 3b-iii, §2, §3, §6, §6.1): the build of a daily batch.
// The test plays the worker: it reads anchor_batch_input, builds the RFC 9162 tree in TypeScript
// (salted leaves, dummy padding, sorted by hash) and hands it to record_anchor_batch, which rebuilds
// every leaf and path in SQL. Tenants A and B (an org, a site, an action each) sign; erasure, sandbox
// and the API role's context are checked with both. Signatures on past days are written as the
// owner with triggers off for that insert only (signed_at is otherwise the time of the write).
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { action, tenant, type Tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BASE_SEPOLIA = "eip155:84532";
const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const DAY = 86_400_000;
const sha = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const leafHash = (data: Buffer) => sha(Buffer.from([0]), data);
const node = (l: Buffer, r: Buffer) => sha(Buffer.from([1]), l, r);
const b64u = (b: Buffer) => b.toString("base64url");

type In = { cut_at: string; signature_id: string; jws: string };
type Leaf = { signature_id: string; leaf_index: number; salt: string; path: string };
type Tree = { cut: string; size: number; root: Buffer; leaves: Leaf[] };

/** The worker's tree (ADR-023 §2.2): salted leaves, padded to max(16, 2^k), sorted by leaf hash. */
function buildTree(rows: In[]): Tree {
  let size = 16;
  while (size < rows.length) size *= 2;
  const real = rows.map((r) => {
    const salt = randomBytes(32);
    return { id: r.signature_id, salt, hash: leafHash(Buffer.concat([salt, Buffer.from(r.jws)])) };
  });
  const all: { id: string | null; salt: Buffer | null; hash: Buffer }[] = [...real];
  while (all.length < size) all.push({ id: null, salt: null, hash: leafHash(randomBytes(32)) });
  all.sort((a, b) => Buffer.compare(a.hash, b.hash));
  const levels: Buffer[][] = [all.map((x) => x.hash)];
  while ((levels.at(-1) ?? []).length > 1) {
    const prev = levels.at(-1) ?? [];
    const next: Buffer[] = [];
    for (let i = 0; i < prev.length; i += 2)
      next.push(node(prev[i] as Buffer, prev[i + 1] as Buffer));
    levels.push(next);
  }
  const leaves: Leaf[] = [];
  all.forEach((x, index) => {
    if (x.id === null || x.salt === null) return;
    const path: Buffer[] = [];
    let i = index;
    for (let l = 0; l < levels.length - 1; l += 1) {
      path.push((levels[l] as Buffer[])[i ^ 1] as Buffer);
      i >>= 1;
    }
    leaves.push({
      signature_id: x.id,
      leaf_index: index,
      salt: x.salt.toString("hex"),
      path: Buffer.concat(path).toString("hex"),
    });
  });
  return {
    cut: rows[0]?.cut_at ?? "",
    size,
    root: (levels.at(-1) as Buffer[])[0] as Buffer,
    leaves,
  };
}

/** The SQLSTATE of a refused call. */
const sqlstate = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    for (let e: unknown = err; e instanceof Error; e = e.cause) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
    throw err;
  }
  throw new Error("the call succeeded");
};

describePg("receipt anchor batch build (0126, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<"A" | "B" | "C", Tenant & { action: string; sandbox: string }>;
  let kid = "";
  let version = 0;
  let midnight = new Date(0);

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** Runs `f` as the owner with triggers off (session_replication_role replica), then on again. */
  const raw = async (f: (c: pg.PoolClient) => Promise<unknown>) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await f(c);
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
  };
  /** A signature of `k`'s action (or its sandbox action) signed `daysAgo` days before today, 01:00 UTC. */
  const sign = async (k: "A" | "B" | "C", daysAgo: number, sandbox = false) => {
    const id = randomUUID();
    version += 1;
    const payload = Buffer.from(`{"n":${String(version)}}`);
    await raw((c) =>
      c.query(
        `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
           payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
         values ($1, $2, $3, $4, $5, $6, sha256($6), $7, 1, 0, $8)`,
        [id, ten[k].org, sandbox ? ten[k].sandbox : ten[k].action, version, kid, payload,
          randomBytes(64), new Date(midnight.getTime() - daysAgo * DAY + 3_600_000)], // prettier-ignore
      ),
    );
    return id;
  };
  const buildJob = async () => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), 'anchor_build', 'claimed', now(), now() + interval '10 minutes', $1, 1)
       returning id`,
      [token],
    );
    return { job: r.rows[0]?.id ?? "", token };
  };
  type J = { job: string; token: string };
  const input = (j: J) =>
    queryRows<In>(
      pgx.worker,
      sql`select cut_at::text as cut_at, signature_id, jws from anchor_batch_input(${j.job}::uuid, ${j.token}::uuid)`,
    );
  const record = (
    j: J,
    t: Tree,
    over: Partial<{
      cut: string;
      size: number;
      root: Buffer;
      leaves: unknown;
      chains: string;
    }> = {},
  ) =>
    // prettier-ignore
    queryRows<{ id: string }>(
      pgx.worker,
      sql`select record_anchor_batch(${j.job}::uuid, ${j.token}::uuid, ${over.cut ?? t.cut}::timestamptz,
            ${over.size ?? t.size}::integer, ${over.root ?? t.root},
            ${JSON.stringify(over.leaves ?? t.leaves)}::jsonb, ${over.chains ?? `{${BASE},${SOLANA}}`}::text[]) as id`,
    ).then((r) => r[0]?.id ?? "");
  const batches = async () =>
    (
      await q<{ period: string; cut: string; size: number; leaves: number }>(
        `select b.period::text as period, to_char(b.cut_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI') as cut,
                b.tree_size as size, (select count(*)::int from receipt_anchor_leaves l where l.batch_id = b.id) as leaves
           from receipt_anchor_batches b order by b.cut_at`,
      )
    ).rows;
  const dayIso = (daysAgo: number) =>
    new Date(midnight.getTime() - daysAgo * DAY).toISOString().slice(0, 16);
  const stored = async () =>
    Number((await q<{ n: string }>("select count(*) as n from receipt_anchor_batches")).rows[0]?.n);

  beforeAll(async () => {
    pgx = await freshPostgres();
    // C is erased by one case; it signs only there.
    for (const k of ["A", "B", "C"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 2, org));
      const w = await withOrg(pgx.app, org, (tx) => workflow(tx, t, "w"));
      const a = await withOrg(pgx.app, org, (tx) => action(tx, t, w, `batch-${k}`));
      const w2 = await withOrg(pgx.app, org, (tx) => workflow(tx, t, "w2"));
      const s = await withOrg(pgx.app, org, (tx) => action(tx, t, w2, `batch-${k}-sandbox`));
      await raw((c) => c.query("update actions set sandbox = true where id = $1", [s.id]));
      ten[k] = { ...t, action: a.id, sandbox: s.id };
    }
    expect(ten.A.site).not.toBe(ten.B.site);
    const { publicKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    kid = `lr-202612-${createHash("sha256").update(pub).digest("hex").slice(0, 8)}`;
    await q("select add_receipt_signing_key($1, $2, 'https://api.anchor.example')", [kid, pub]);
    midnight =
      (await q<{ m: Date }>("select date_trunc('day', now(), 'UTC') as m")).rows[0]?.m ?? midnight;
  });
  afterAll(async () => {
    await pgx.close();
  });
  // Each case starts with no batch and no signature.
  beforeEach(async () => {
    await raw(async (c) => {
      for (const t of [
        "receipt_anchor_events",
        "receipt_anchor_attempts",
        "receipt_anchor_leaves",
        "receipt_anchor_batches",
        "receipt_anchor_jobs",
        "receipt_signatures",
      ])
        // prettier-ignore
        await c.query(`delete from ${t}`);
    });
  });

  it("grants: only levyrail_worker executes the two functions; the seven helpers are nobody's", async () => {
    const pub = ["anchor_batch_input(uuid, uuid)",
      "record_anchor_batch(uuid, uuid, timestamptz, integer, bytea, jsonb, text[])"]; // prettier-ignore
    const internal = ["anchor_b64u(bytea)", "anchor_jws(text, bytea, bytea)", "anchor_cap()",
      "anchor_eligible_signatures()", "anchor_next_cut()", "anchor_path_root(bytea, integer, bytea)",
      "anchor_build_claim(uuid, uuid)"]; // prettier-ignore
    const rows = (
      await q<{ fn: string; role: string; ok: boolean }>(
        `select f as fn, r as role, has_function_privilege(r, f, 'EXECUTE') as ok from unnest($1::text[]) f,
           unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker']) r`,
        [[...pub, ...internal]],
      )
    ).rows;
    for (const r of rows)
      expect([r.fn, r.role, r.ok]).toEqual([r.fn, r.role, r.role === "levyrail_worker" && pub.includes(r.fn)]); // prettier-ignore
    const defs = await q<{ name: string; definer: boolean; config: string[] | null; pub: number }>(
      `select p.proname as name, p.prosecdef as definer, p.proconfig as config,
              (select count(*)::int from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                where a.grantee = 0) as pub
         from pg_proc p where p.oid = any($1::regprocedure[])`,
      [[...pub, ...internal]],
    );
    expect(defs.rows.length).toBe(9);
    for (const d of defs.rows) {
      expect(d.definer).toBe(["anchor_batch_input", "record_anchor_batch"].includes(d.name));
      expect(d.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      expect(d.pub).toBe(0);
    }
  });

  it("by trying: the API role, in org A's or B's context or none, calls neither", async () => {
    await sign("A", 2);
    const j = await buildJob();
    for (const ctx of [ten.A.org, ten.B.org, null]) {
      const run = (query: ReturnType<typeof sql>) =>
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query));
      await expectDbError(run(sql`select * from anchor_batch_input(${j.job}::uuid, ${j.token}::uuid)`), /permission denied/); // prettier-ignore
      await expectDbError(
        run(sql`select record_anchor_batch(${j.job}::uuid, ${j.token}::uuid, now(), 16, '\\x00'::bytea, '[]'::jsonb, '{eip155:8453}'::text[])`),
        /permission denied/,
      ); // prettier-ignore
    }
  });

  it("the JWS is rebuilt exactly as the API serves it", async () => {
    const id = await sign("A", 2);
    const row = (
      await q<{ payload: Buffer; signature: Buffer }>(
        "select payload, signature from receipt_signatures where id = $1",
        [id],
      )
    ).rows[0];
    const header = b64u(Buffer.from(`{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-receipt+jws"}`));
    const rows = await input(await buildJob());
    expect(rows.map((r) => r.jws)).toEqual([
      `${header}.${b64u(row?.payload as Buffer)}.${b64u(row?.signature as Buffer)}`,
    ]);
  });

  it("three days down: three batches with consecutive cuts, oldest first, each with only its day's signatures", async () => {
    const days: Record<number, string[]> = {
      3: [await sign("A", 3)],
      2: [await sign("A", 2), await sign("B", 2)],
      1: [await sign("B", 1)],
    };
    await sign("A", 0); // today: waits for tomorrow's cut
    const j = await buildJob();
    for (const d of [3, 2, 1]) {
      const rows = await input(j);
      expect(rows.map((r) => r.signature_id).sort()).toEqual([...(days[d] ?? [])].sort());
      expect(new Date(rows[0]?.cut_at ?? "").toISOString().slice(0, 16)).toBe(dayIso(d - 1));
      await record(j, buildTree(rows));
    }
    expect(await input(j)).toEqual([]);
    expect(await batches()).toEqual([3, 2, 1].map((d) => ({
      period: dayIso(d).slice(0, 10), cut: dayIso(d - 1), size: 16, leaves: (days[d] ?? []).length,
    }))); // prettier-ignore
    // Each batch: `built`, then `pending` per chain in order, and one queued send per chain.
    const ev = await q<{ s: string }>(
      `select string_agg(e.seq || ':' || e.state || ':' || coalesce(e.chain, '-'), ',' order by e.seq) as s
         from receipt_anchor_events e group by e.batch_id`,
    );
    expect(new Set(ev.rows.map((r) => r.s))).toEqual(new Set([`1:built:-,2:pending:${BASE},3:pending:${SOLANA}`])); // prettier-ignore
    const sends = await q<{ n: number }>(
      "select count(*)::int as n from receipt_anchor_jobs where kind = 'anchor_send' and status = 'queued'",
    );
    expect(sends.rows[0]?.n).toBe(6);
    // The leaves are each tenant's own: org and action from the signature.
    const leaves = await q<{ org: string; action: string }>(
      "select l.org_id as org, l.action_id as action from receipt_anchor_leaves l order by 1",
    );
    for (const l of leaves.rows)
      expect([ten.A, ten.B].some((t) => t.org === l.org && t.action === l.action)).toBe(true);
  });

  it("a day with no signature gets no batch and no label; a late signature joins the next batch", async () => {
    const old = await sign("A", 5);
    const b = await sign("B", 2);
    const j = await buildJob();
    const first = await input(j);
    expect(first.map((r) => r.signature_id)).toEqual([old]);
    await record(j, buildTree(first));
    // Committed after its day's batch was built, a signature of day 5 joins the next batch.
    const late = await sign("B", 5);
    const second = await input(j);
    expect(second.map((r) => [r.signature_id, new Date(r.cut_at).toISOString().slice(0, 16)])).toEqual([[late, dayIso(3)]]); // prettier-ignore
    await record(j, buildTree(second));
    // Days 3 and 2 had no signature: the next batch is day 2's own (cut at day 1's midnight).
    const third = await input(j);
    expect(third.map((r) => [r.signature_id, new Date(r.cut_at).toISOString().slice(0, 16)])).toEqual([[b, dayIso(1)]]); // prettier-ignore
    await record(j, buildTree(third));
    expect(await input(j)).toEqual([]);
    expect((await batches()).map((x) => x.cut)).toEqual([dayIso(4), dayIso(3), dayIso(1)]);
  });

  it("eligible only: not sandbox, not of an erased org, not yet in a batch", async () => {
    const a = await sign("A", 2);
    const sandbox = await sign("A", 2, true);
    const b = await sign("C", 2);
    const person = await q<{ id: string }>(
      "insert into people (id, email) values (gen_random_uuid(), $1) returning id",
      [`erased-${randomUUID()}@b.example`],
    );
    const req = await q<{ id: string }>(
      `insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
       values (gen_random_uuid(), $1, array[$2::uuid], $3, 'operator one', 'request', '{}'::jsonb) returning id`,
      [person.rows[0]?.id, ten.C.org, "ab".repeat(32)],
    );
    const j = await buildJob();
    expect((await input(j)).map((r) => r.signature_id).sort()).toEqual([a, b].sort());
    await q(
      "insert into org_content_erasures (org_id, erased_at, erasure_request_id) values ($1, now(), $2)",
      [ten.C.org, req.rows[0]?.id],
    );
    const rows = await input(j);
    expect(rows.map((r) => r.signature_id)).toEqual([a]);
    // Handing C's or the sandbox signature in anyway, with its real JWS, is refused; nothing is stored.
    for (const id of [b, sandbox]) {
      const jws = (await q<{ jws: string }>("select anchor_jws(kid, payload, signature) as jws from receipt_signatures where id = $1", [id])).rows[0]?.jws ?? ""; // prettier-ignore
      const forged = buildTree([...rows, { cut_at: rows[0]?.cut_at ?? "", signature_id: id, jws }]);
      expect([id, await sqlstate(record(j, forged))]).toEqual([id, "LRA07"]);
    }
    expect(await stored()).toBe(0);
  });

  it("every check of record_anchor_batch refuses as anchor_batch_mismatch (LRA07) and stores nothing", async () => {
    for (const k of ["A", "B", "A"] as const) await sign(k, 2);
    const j = await buildJob();
    const rows = await input(j);
    const t = buildTree(rows);
    const first = t.leaves[0] as Leaf;
    const flip = (hex: string, at = 0) =>
      hex.slice(0, at) + (hex[at] === "0" ? "1" : "0") + hex.slice(at + 1);
    const cases: Record<string, Parameters<typeof record>[2]> = {
      "the cut a day early": { cut: new Date(new Date(t.cut).getTime() - DAY).toISOString() },
      "the cut a day late": { cut: new Date(new Date(t.cut).getTime() + DAY).toISOString() },
      "tree_size not the smallest": { size: 32 },
      "another root": { root: randomBytes(32) },
      "a short root": { root: randomBytes(31) },
      "a salt changed": { leaves: [{ ...first, salt: flip(first.salt) }, ...t.leaves.slice(1)] },
      "a path changed": {
        leaves: [{ ...first, path: flip(first.path, 70) }, ...t.leaves.slice(1)],
      },
      "a path too short": {
        leaves: [{ ...first, path: first.path.slice(64) }, ...t.leaves.slice(1)],
      },
      // The last leaf (highest hash) keeps the order; its path still reaches the root.
      "an index out of the tree": { leaves: [...t.leaves.slice(0, -1), { ...(t.leaves.at(-1) as Leaf), leaf_index: (t.leaves.at(-1) as Leaf).leaf_index + 16 }] }, // prettier-ignore
      // A subset of the day: every path checks; a signature is left out.
      "a signature left out": { leaves: t.leaves.slice(1) },
      "an index repeated": { leaves: [first, { ...(t.leaves[1] as Leaf), leaf_index: first.leaf_index }, ...t.leaves.slice(2)] }, // prettier-ignore
      "a signature repeated": { leaves: [first, { ...(t.leaves[1] as Leaf), signature_id: first.signature_id }, ...t.leaves.slice(2)] }, // prettier-ignore
      "a leaf missing its salt": { leaves: [{ ...first, salt: undefined }, ...t.leaves.slice(1)] },
      "an unknown signature": { leaves: [{ ...first, signature_id: randomUUID() }, ...t.leaves.slice(1)] }, // prettier-ignore
      "no leaf": { leaves: [] },
    };
    for (const [name, over] of Object.entries(cases))
      expect([name, await sqlstate(record(j, t, over))]).toEqual([name, "LRA07"]);
    // One signature twice with two salts, another left out: every path checks, the count matches.
    const twice = buildTree([rows[0] as In, rows[0] as In, ...rows.slice(2)]);
    expect(await sqlstate(record(j, twice))).toBe("LRA07");
    expect(await stored()).toBe(0);
    // Bad input that is not a tree at all.
    expect(await sqlstate(record(j, t, { chains: "{}" }))).toBe("23514");
    expect(await sqlstate(record(j, t, { chains: `{${BASE},${BASE}}` }))).toBe("23514");
    // A test network and a mainnet in one batch (C4 S1 on #1531): both mixes are refused.
    expect(await sqlstate(record(j, t, { chains: `{${BASE},${SOLANA_DEVNET}}` }))).toBe("23514");
    expect(await sqlstate(record(j, t, { chains: `{${BASE},${BASE_SEPOLIA}}` }))).toBe("23514");
    expect(await stored()).toBe(0);
    expect(await sqlstate(record(j, t, { leaves: { a: 1 } }))).toBe("23514");
    // The right tree is accepted.
    await record(j, t);
    expect(await stored()).toBe(1);
  });

  it("the order rule: a leaf with a higher hash never has a lower index", async () => {
    for (const k of ["A", "B"] as const) await sign(k, 2);
    const j = await buildJob();
    const rows = await input(j);
    // Two real leaves only, the second one's hash larger: give them each other's positions in a
    // tree built for that order, so every path checks but the order is wrong.
    const salts = rows.map(() => randomBytes(32));
    const hs = rows.map((r, i) =>
      leafHash(Buffer.concat([salts[i] as Buffer, Buffer.from(r.jws)])),
    );
    const order = Buffer.compare(hs[0] as Buffer, hs[1] as Buffer) < 0 ? [1, 0] : [0, 1];
    const all = [hs[order[0] as number] as Buffer, hs[order[1] as number] as Buffer];
    while (all.length < 16) all.push(leafHash(randomBytes(32)));
    let level = all;
    const levels = [level];
    while (level.length > 1) {
      const next: Buffer[] = [];
      for (let i = 0; i < level.length; i += 2) next.push(node(level[i] as Buffer, level[i + 1] as Buffer)); // prettier-ignore
      levels.push(next);
      level = next;
    }
    const pathOf = (index: number) => {
      const p: Buffer[] = [];
      let i = index;
      for (let l = 0; l < levels.length - 1; l += 1) {
        p.push((levels[l] as Buffer[])[i ^ 1] as Buffer);
        i >>= 1;
      }
      return Buffer.concat(p).toString("hex");
    };
    const leaves = [0, 1].map((pos) => {
      const r = order[pos] as number;
      return { signature_id: rows[r]?.signature_id, leaf_index: pos, salt: (salts[r] as Buffer).toString("hex"), path: pathOf(pos) }; // prettier-ignore
    });
    const t = { cut: rows[0]?.cut_at ?? "", size: 16, root: (level[0] as Buffer), leaves: leaves as Leaf[] }; // prettier-ignore
    expect(await sqlstate(record(j, t))).toBe("LRA07");
    expect(await stored()).toBe(0);
  });

  it("the test networks alone make a batch, one send job each", async () => {
    await sign("A", 1);
    await sign("B", 1);
    const j = await buildJob();
    const t = buildTree(await input(j));
    await record(j, t, { chains: `{${BASE_SEPOLIA},${SOLANA_DEVNET}}` });
    expect(await stored()).toBe(1);
    const sends = await q<{ chain: string }>(
      "select chain from receipt_anchor_jobs where kind = 'anchor_send' order by chain",
    );
    expect(sends.rows.map((r) => r.chain)).toEqual([BASE_SEPOLIA, SOLANA_DEVNET]);
  });

  // 2^20 rows is too many for a test: the cap is lowered to 2 inside this case's own transaction,
  // and the real constant is pinned by the catalog read at its start.
  it("the cap: more eligible signatures than the cap before the cut is refused (LRA06), never folded", async () => {
    expect((await q<{ c: number }>("select anchor_cap() as c")).rows[0]?.c).toBe(1048576);
    for (const k of ["A", "B", "A"] as const) await sign(k, 2);
    const j = await buildJob();
    const rows = await input(j);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("create or replace function anchor_cap() returns integer language sql immutable set search_path = pg_catalog, public, pg_temp as $$ select 2 $$"); // prettier-ignore
      await c.query("set local role levyrail_worker");
      await c.query("savepoint before_input");
      expect(await sqlstate(c.query("select * from anchor_batch_input($1, $2)", [j.job, j.token]))).toBe("LRA06"); // prettier-ignore
      await c.query("rollback to savepoint before_input");
      // A worker that keeps only the cap's worth of the day is refused the same way.
      const two = buildTree(rows.slice(0, 2));
      expect(await sqlstate(c.query("select record_anchor_batch($1, $2, $3, $4, $5, $6, $7)", [j.job, j.token, two.cut, two.size, two.root, JSON.stringify(two.leaves), `{${BASE}}`]))).toBe("LRA06"); // prettier-ignore
    } finally {
      await c.query("rollback");
      c.release();
    }
    expect((await input(j)).length).toBe(3);
  });

  it("UTC whatever the session's TimeZone: the cut is a UTC midnight under Pacific/Kiritimati and America/Los_Angeles", async () => {
    await sign("A", 2);
    await sign("B", 1);
    const j = await buildJob();
    for (const tz of ["Pacific/Kiritimati", "America/Los_Angeles"]) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query(`set local timezone = '${tz}'`);
        await c.query("set local role levyrail_worker");
        const r = await c.query<{ cut: string }>(
          "select to_char(cut_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI') as cut from anchor_batch_input($1, $2) limit 1",
          [j.job, j.token],
        );
        expect([tz, r.rows[0]?.cut]).toEqual([tz, dayIso(1)]);
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set timezone = 'Pacific/Kiritimati'");
      await c.query("set role levyrail_worker");
      const rows = (await c.query<In>("select cut_at::text as cut_at, signature_id, jws from anchor_batch_input($1, $2)", [j.job, j.token])).rows; // prettier-ignore
      const t = buildTree(rows);
      await c.query(
        "select record_anchor_batch($1, $2, $3::timestamptz, $4, $5, $6::jsonb, $7::text[])",
        [j.job, j.token, t.cut, t.size, t.root, JSON.stringify(t.leaves), `{${BASE}}`],
      );
    } finally {
      await c.query("reset role; reset timezone");
      c.release();
    }
    expect((await batches()).map((b) => b.cut)).toEqual([dayIso(1)]);
  });

  it("a live claim of an anchor_build job only", async () => {
    await sign("A", 2);
    const j = await buildJob();
    const t = buildTree(await input(j));
    expect(await sqlstate(input({ ...j, token: randomUUID() }))).toBe("55P03");
    expect(await sqlstate(record({ ...j, token: randomUUID() }, t))).toBe("55P03");
    const send = await q<{ id: string }>(
      `with b as (insert into receipt_anchor_jobs (id, kind, status, run_after) values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id),
            bt as (insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
                   select gen_random_uuid(), '2020-01-01', '2020-01-02T00:00:00Z', 16, $1, b.id from b returning id)
       insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       select gen_random_uuid(), 'anchor_send', bt.id, $2, 'claimed', now(), now() + interval '10 minutes', $3, 1 from bt returning id`,
      [randomBytes(32), BASE, j.token],
    );
    const s = { job: send.rows[0]?.id ?? "", token: j.token };
    expect(await sqlstate(input(s))).toBe("23514");
    expect(await sqlstate(record(s, t))).toBe("23514");
  });
});

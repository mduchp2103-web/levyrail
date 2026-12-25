// REAL POSTGRES: migration 0165 (ADR-035 §4, PR 2 of §10, second part): the build job queues the
// timestamp of the batch it built (enqueue_anchor_timestamp, in one transaction with
// record_anchor_batch), and the timestamp job reads what it asks for (anchor_timestamp_input).
// Batches and jobs are written here as the tables' owner, except in the case that builds two real
// batches (two days, tenants A and B) with record_anchor_batch. The tables hold no tenant data; the
// API role is tried in org A's and B's context and in none.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AnchorClaim,
  AnchorDbError,
  type Db,
  AnchorRefused,
  anchorTimestampInput,
  claimAnchorJobs,
  enqueueAnchorTimestamp,
  withOrg,
} from "../src/index.js";
import { action, tenant, type Tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PUBLIC = ["enqueue_anchor_timestamp(uuid, uuid, uuid)", "anchor_timestamp_input(uuid, uuid)"];
const ROLES = ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker"];
const TABLES = ["receipt_anchor_timestamps", "receipt_anchor_timestamp_events"];
const DAY = 86_400_000;
const sha = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();

type In = { cut_at: string; signature_id: string; jws: string };
type Leaf = { signature_id: string; leaf_index: number; salt: string; path: string };

/** The worker's tree (ADR-023 §2.2), as in receipt-anchor-batch-fns: salted, padded, sorted. */
function buildTree(rows: In[]) {
  let size = 16;
  while (size < rows.length) size *= 2;
  const all: { id: string | null; salt: Buffer | null; hash: Buffer }[] = rows.map((r) => {
    const salt = randomBytes(32);
    return { id: r.signature_id, salt, hash: sha(Buffer.from([0]), salt, Buffer.from(r.jws)) };
  });
  while (all.length < size)
    all.push({ id: null, salt: null, hash: sha(Buffer.from([0]), randomBytes(32)) });
  all.sort((a, b) => Buffer.compare(a.hash, b.hash));
  const levels: Buffer[][] = [all.map((x) => x.hash)];
  while ((levels.at(-1) ?? []).length > 1) {
    const prev = levels.at(-1) ?? [];
    const next: Buffer[] = [];
    for (let i = 0; i < prev.length; i += 2)
      next.push(sha(Buffer.from([1]), prev[i] as Buffer, prev[i + 1] as Buffer));
    levels.push(next);
  }
  const leaves: Leaf[] = [];
  all.forEach((x, index) => {
    if (x.id === null || x.salt === null) return;
    const path: Buffer[] = [];
    for (let l = 0, i = index; l < levels.length - 1; l += 1, i >>= 1)
      path.push((levels[l] as Buffer[])[i ^ 1] as Buffer);
    leaves.push({ signature_id: x.id, leaf_index: index, salt: x.salt.toString("hex"),
      path: Buffer.concat(path).toString("hex") }); // prettier-ignore
  });
  return { cut: rows[0]?.cut_at ?? "", size, root: (levels.at(-1) as Buffer[])[0] as Buffer, leaves }; // prettier-ignore
}

/** The SQLSTATE and DETAIL of a refused call. */
const refusal = async (p: Promise<unknown>): Promise<[string, string | null]> => {
  try {
    await p;
  } catch (err) {
    for (let e: unknown = err; e instanceof Error; e = e.cause) {
      const { code, detail } = e as { code?: unknown; detail?: unknown };
      if (typeof code === "string") return [code, typeof detail === "string" ? detail : null];
    }
    throw err;
  }
  throw new Error("the call succeeded");
};

type Claim = { job: string; token: string };
type Input = { root: Buffer; built_at: string; open_attempt: number | null; open_nonce: Buffer | null }; // prettier-ignore

describePg("anchor timestamp enqueue and input (0165, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant & { action: string }>;
  let kid = "";
  let version = 0;
  let day = 0;
  let midnight = new Date(0);

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** A claimed job of `kind` (a build has no batch; a send has a chain), with its token. */
  const claimed = async (kind = "anchor_build", b: string | null = null): Promise<Claim> => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $1, $2, $3, 'claimed', now(), now() + interval '10 minutes', $4, 1)
       returning id`,
      [kind, b, kind === "anchor_send" ? "eip155:8453" : null, token],
    );
    return { job: r.rows[0]?.id ?? "", token };
  };
  /** A batch built by `build` (written as the owner, on a day of its own in 2000). */
  const batch = async (build: Claim) => {
    day += 1;
    const cut = new Date(Date.UTC(2000, 0, 1 + day));
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       values (gen_random_uuid(), $1::date, $2, 16, $3, $4) returning id`,
      [new Date(cut.getTime() - DAY).toISOString().slice(0, 10), cut, randomBytes(32), build.job],
    );
    return r.rows[0]?.id ?? "";
  };
  const enqueue = (j: Claim, b: string | null) =>
    queryRows<{ id: string }>(
      pgx.worker,
      sql`select enqueue_anchor_timestamp(${j.job}::uuid, ${j.token}::uuid, ${b}::uuid) as id`,
    ).then((r) => r[0]?.id ?? "");
  const input = (j: Claim) =>
    queryRows<Input>(
      pgx.worker,
      sql`select root, to_json(built_at) #>> '{}' as built_at, open_attempt, open_nonce
            from anchor_timestamp_input(${j.job}::uuid, ${j.token}::uuid)`,
    );
  const attempt = (j: Claim, nonce: Buffer) =>
    queryRows<{ n: number }>(
      pgx.worker,
      sql`select record_anchor_timestamp_attempt(${j.job}::uuid, ${j.token}::uuid, ${nonce}) as n`,
    ).then((r) => r[0]?.n);
  const settle = (j: Claim, n: number) =>
    queryRows<{ s: string }>(
      pgx.worker,
      sql`select settle_anchor_timestamp(${j.job}::uuid, ${j.token}::uuid, ${n}::integer, 'unknown',
            'timeout', null, null, null) as s`,
    ).then((r) => r[0]?.s);
  /** The job back as claimed with a new token, as claim_anchor_jobs would hand it out. */
  const reclaim = async (job: string): Promise<Claim> => {
    const token = randomUUID();
    await q(
      `update receipt_anchor_jobs set status = 'claimed', run_after = now(), claim_token = $2,
              lease_until = now() + interval '10 minutes', claims = claims + 1 where id = $1`,
      [job, token],
    );
    return { job, token };
  };
  /** The batch's anchor_timestamp jobs: id, status, chain, how many minutes until due. */
  const tsJobs = async (b: string) =>
    (
      await q<{ id: string; status: string; chain: string | null; due: boolean }>(
        `select id, status, chain, run_after <= clock_timestamp() as due from receipt_anchor_jobs
          where batch_id = $1 and kind = 'anchor_timestamp' order by created_at`,
        [b],
      )
    ).rows;
  /** The batch's root and built_at as stored. */
  const stored = async (b: string) =>
    (
      await q<{ root: Buffer; built_at: string }>(
        "select root, to_json(built_at) #>> '{}' as built_at from receipt_anchor_batches where id = $1",
        [b],
      )
    ).rows[0];
  /** A signature of `k`'s action signed `daysAgo` days before today, 01:00 UTC (as the owner). */
  const sign = async (k: "A" | "B", daysAgo: number) => {
    version += 1;
    const payload = Buffer.from(`{"n":${String(version)}}`);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query(
        `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
           payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
         values (gen_random_uuid(), $1, $2, $3, $4, $5, sha256($5), $6, 1, 0, $7)`,
        [ten[k].org, ten[k].action, version, kid, payload, randomBytes(64),
          new Date(midnight.getTime() - daysAgo * DAY + 3_600_000)], // prettier-ignore
      );
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 2, org));
      const w = await withOrg(pgx.app, org, (tx) => workflow(tx, t, "w"));
      const a = await withOrg(pgx.app, org, (tx) => action(tx, t, w, `ts-${k}`));
      ten[k] = { ...t, action: a.id };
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

  it("grants: only levyrail_worker executes the two functions; owner functions with a pinned search_path", async () => {
    const fns = (
      await q<{ fn: string; role: string; ok: boolean }>(
        `select f as fn, r as role, has_function_privilege(r, f, 'EXECUTE') as ok
           from unnest($1::text[]) f, unnest($2::text[]) r`,
        [PUBLIC, ROLES],
      )
    ).rows;
    expect(fns.length).toBe(8);
    for (const r of fns) expect([r.fn, r.role, r.ok]).toEqual([r.fn, r.role, r.role === "levyrail_worker"]); // prettier-ignore
    const defs = await q<{ definer: boolean; config: string[] | null; pub: number }>(
      `select p.prosecdef as definer, p.proconfig as config,
              (select count(*)::int from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                where a.grantee = 0) as pub
         from pg_proc p where p.oid = any($1::regprocedure[])`,
      [PUBLIC],
    );
    expect(defs.rows).toEqual(
      PUBLIC.map(() => ({ definer: true, config: ["search_path=pg_catalog, public, pg_temp"], pub: 0 })), // prettier-ignore
    );
  });

  it("by trying: the API role, in org A's or B's context or none, calls neither; the worker reads neither table", async () => {
    const build = await claimed();
    const b = await batch(build);
    const ts = await claimed("anchor_timestamp", b);
    for (const ctx of [ten.A.org, ten.B.org, null]) {
      const run = (query: ReturnType<typeof sql>) =>
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query));
      await expectDbError(run(sql`select enqueue_anchor_timestamp(${build.job}::uuid, ${build.token}::uuid, ${b}::uuid)`), /permission denied/); // prettier-ignore
      await expectDbError(run(sql`select * from anchor_timestamp_input(${ts.job}::uuid, ${ts.token}::uuid)`), /permission denied/); // prettier-ignore
    }
    for (const t of TABLES)
      await expectDbError(pgx.worker.execute(sql.raw(`select * from ${t}`)), /permission denied/);
    const sel = await q<{ ok: boolean }>(
      "select bool_or(has_table_privilege('levyrail_worker', t, 'SELECT')) as ok from unnest($1::text[]) t",
      [TABLES],
    );
    expect(sel.rows[0]?.ok).toBe(false);
    // Nothing was queued by the refused calls: only the job written above.
    expect((await tsJobs(b)).map((j) => j.id)).toEqual([ts.job]);
  });

  it("enqueue under the live build claim: a queued anchor_timestamp job keyed to the batch, due now, no event", async () => {
    const build = await claimed();
    const [b1, b2] = [await batch(build), await batch(build)];
    const id1 = await enqueue(build, b1);
    const id2 = await enqueue(build, b2);
    expect(id1).not.toBe(id2);
    for (const [b, id] of [
      [b1, id1],
      [b2, id2],
    ] as const)
      expect(await tsJobs(b)).toEqual([{ id, status: "queued", chain: null, due: true }]);
    // The build job keeps its claim (it builds the next missed day under it, 0126).
    const j = await q<{ status: string }>("select status from receipt_anchor_jobs where id = $1", [build.job]); // prettier-ignore
    expect(j.rows[0]?.status).toBe("claimed");
    // No state event: with none, the receipt function says pending from the job (§4).
    const ev = await q<{ n: number }>(
      "select count(*)::int as n from receipt_anchor_timestamp_events where batch_id = any($1::uuid[])",
      [[b1, b2]],
    );
    expect(ev.rows[0]?.n).toBe(0);
  });

  it("enqueue needs a live claim of an anchor_build job: a wrong, ended or finished claim, or another kind, is refused", async () => {
    const build = await claimed();
    const b = await batch(build);
    expect(await refusal(enqueue({ ...build, token: randomUUID() }, b))).toEqual(["55P03", null]);
    const send = await claimed("anchor_send", b);
    expect((await refusal(enqueue(send, b)))[0]).toBe("23514");
    const ts = await claimed("anchor_timestamp", b);
    expect((await refusal(enqueue(ts, b)))[0]).toBe("23514");
    await q("update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1", [build.job]); // prettier-ignore
    expect(await refusal(enqueue(build, b))).toEqual(["55P03", null]);
    const done = await claimed();
    const b2 = await batch(done);
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where id = $1", [done.job]); // prettier-ignore
    expect(await refusal(enqueue(done, b2))).toEqual(["55P03", null]);
    expect(await tsJobs(b2)).toEqual([]);
  });

  it("enqueue of a batch the claimed build job did not build, or of none, is refused (LRA12)", async () => {
    const mine = await claimed();
    const other = await claimed();
    const theirs = await batch(other);
    const own = await batch(mine);
    expect(await refusal(enqueue(mine, theirs))).toEqual(["LRA12", "not_this_build"]);
    expect(await refusal(enqueue(mine, randomUUID()))).toEqual(["LRA12", "not_this_build"]);
    expect(await refusal(enqueue(mine, null))).toEqual(["LRA12", "not_this_build"]);
    await expectDbError(enqueue(mine, theirs), /anchor_timestamp_enqueue_refused/);
    expect(await tsJobs(theirs)).toEqual([]);
    // Its own batch is queued, and the other job queues its own.
    expect(await tsJobs(own)).toEqual([]);
    await enqueue(mine, own);
    await enqueue(other, theirs);
    expect((await tsJobs(own)).length).toBe(1);
    expect((await tsJobs(theirs)).length).toBe(1);
  });

  it("a batch built under an earlier claim of the same build job is accepted (§4: any batch that job built)", async () => {
    const first = await claimed();
    const older = await batch(first);
    // The build job is deferred and claimed again the next day, with a new token.
    const again = await reclaim(first.job);
    const newer = await batch(again);
    expect(await refusal(enqueue(first, older))).toEqual(["55P03", null]);
    const id = await enqueue(again, older);
    expect(await tsJobs(older)).toEqual([{ id, status: "queued", chain: null, due: true }]);
    await enqueue(again, newer);
    expect((await tsJobs(newer)).length).toBe(1);
  });

  it("a second enqueue is refused whatever the first job's status; so is one after an attempt", async () => {
    const build = await claimed();
    const [b1, b2] = [await batch(build), await batch(build)];
    const id = await enqueue(build, b1);
    expect(await refusal(enqueue(build, b1))).toEqual(["LRA12", "already_asked"]);
    for (const [status, token] of [
      ["claimed", randomUUID()],
      ["done", null],
    ]) {
      await q(
        `update receipt_anchor_jobs set status = $2, claim_token = $3,
                lease_until = case when $3::uuid is null then null else now() + interval '1 minute' end
          where id = $1`,
        [id, status, token],
      );
      expect(await refusal(enqueue(build, b1))).toEqual(["LRA12", "already_asked"]);
    }
    expect((await tsJobs(b1)).length).toBe(1);
    // b2 has no anchor_timestamp job but an attempt (written as the owner under its send job): the
    // attempt alone refuses the enqueue.
    const send = await claimed("anchor_send", b2);
    await q(
      `insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, made_by)
       values (gen_random_uuid(), $1, 1, $2, $3, 'worker')`,
      [b2, randomBytes(8), send.job],
    );
    expect(await refusal(enqueue(build, b2))).toEqual(["LRA12", "already_asked"]);
    expect(await tsJobs(b2)).toEqual([]);
  });

  it("enqueue and record_anchor_batch in one transaction: both commit, or neither (two days, A and B)", async () => {
    await sign("A", 2);
    await sign("B", 2);
    await sign("B", 1);
    const build = await claimed();
    const count = async () =>
      (
        await q<{ batches: number; jobs: number }>(
          `select (select count(*)::int from receipt_anchor_batches where build_job_id = $1) as batches,
                  (select count(*)::int from receipt_anchor_jobs j join receipt_anchor_batches b
                     on b.id = j.batch_id where b.build_job_id = $1 and j.kind = 'anchor_timestamp') as jobs`,
          [build.job],
        )
      ).rows[0];
    const steps = async (tx: Db, target?: string) => {
      const rows = await queryRows<In>(tx, sql`select cut_at::text as cut_at, signature_id, jws from anchor_batch_input(${build.job}::uuid, ${build.token}::uuid)`); // prettier-ignore
      const t = buildTree(rows);
      const [r] = await queryRows<{ id: string }>(tx,
          sql`select record_anchor_batch(${build.job}::uuid, ${build.token}::uuid, ${t.cut}::timestamptz,
                ${t.size}::integer, ${t.root}, ${JSON.stringify(t.leaves)}::jsonb, '{eip155:8453}'::text[]) as id`); // prettier-ignore
      const b = r?.id ?? "";
      const [e] = await queryRows<{ id: string }>(tx,
          sql`select enqueue_anchor_timestamp(${build.job}::uuid, ${build.token}::uuid, ${target ?? b}::uuid) as id`); // prettier-ignore
      return { batch: b, job: e?.id ?? "", root: t.root };
    };
    const recordAndEnqueue = (target?: string) => pgx.worker.transaction((tx) => steps(tx, target));
    // A refused enqueue takes the batch with it.
    expect((await refusal(recordAndEnqueue(randomUUID())))[0]).toBe("LRA12");
    expect(await count()).toEqual({ batches: 0, jobs: 0 });
    // A rollback after both leaves neither.
    await expect(
      pgx.worker.transaction(async (tx) => {
        const x = await steps(tx);
        expect((await tsJobs(x.batch)).length).toBe(0); // not visible outside before commit
        tx.rollback();
      }),
    ).rejects.toThrow();
    expect(await count()).toEqual({ batches: 0, jobs: 0 });
    // Committed: the batch and its job, for each of the two days.
    const first = await recordAndEnqueue();
    const second = await recordAndEnqueue();
    expect(await count()).toEqual({ batches: 2, jobs: 2 });
    for (const x of [first, second]) {
      expect(await tsJobs(x.batch)).toEqual([{ id: x.job, status: "queued", chain: null, due: true }]); // prettier-ignore
      expect((await stored(x.batch))?.root.equals(x.root)).toBe(true);
    }
    const periods = await q<{ p: string }>(
      "select period::text as p from receipt_anchor_batches where build_job_id = $1 order by period",
      [build.job],
    );
    expect(periods.rows.map((r) => r.p)).toEqual(
      [2, 1].map((d) => new Date(midnight.getTime() - d * DAY).toISOString().slice(0, 10)),
    );
  });

  it("input: the batch's root and built_at, the open attempt and its nonce, then none once settled (two batches)", async () => {
    const build = await claimed();
    const bs = [await batch(build), await batch(build)];
    const js = [] as Claim[];
    for (const b of bs) js.push(await reclaim(await enqueue(build, b)));
    const nonces = [randomBytes(8), randomBytes(8)];
    for (const [i, b] of bs.entries()) {
      const s = await stored(b);
      const j = js[i] as Claim;
      expect(await input(j)).toEqual([{ root: s?.root, built_at: s?.built_at, open_attempt: null, open_nonce: null }]); // prettier-ignore
      expect(await attempt(j, nonces[i] as Buffer)).toBe(1);
    }
    for (const [i, b] of bs.entries()) {
      const s = await stored(b);
      expect(await input(js[i] as Claim)).toEqual([{ root: s?.root, built_at: s?.built_at, open_attempt: 1, open_nonce: nonces[i] }]); // prettier-ignore
    }
    // Settled (unknown): the job is deferred; claimed again, it reads no open attempt.
    expect(await settle(js[0] as Claim, 1)).toBe("pending");
    const again = await reclaim((js[0] as Claim).job);
    const s0 = await stored(bs[0] as string);
    expect(await input(again)).toEqual([{ root: s0?.root, built_at: s0?.built_at, open_attempt: null, open_nonce: null }]); // prettier-ignore
    // The next attempt is the open one now.
    const n2 = randomBytes(8);
    expect(await attempt(again, n2)).toBe(2);
    expect((await input(again))[0]?.open_attempt).toBe(2);
    expect((await input(again))[0]?.open_nonce).toEqual(n2);
    // The other batch still reads its own attempt 1.
    expect((await input(js[1] as Claim))[0]?.open_nonce).toEqual(nonces[1]);
  });

  it("search_path: temporary tables of the same names in the worker's session change neither enqueue nor input", async () => {
    const build = await claimed();
    const b = await batch(build);
    const c = await pgx.adminPool.connect();
    let id: string;
    try {
      await c.query("set role levyrail_worker");
      await c.query(
        "create temp table receipt_anchor_jobs (id uuid, kind text, batch_id uuid, status text)",
      );
      await c.query("create temp table receipt_anchor_batches (id uuid, root bytea, built_at timestamptz, build_job_id uuid)"); // prettier-ignore
      await c.query("create temp table receipt_anchor_timestamps (id uuid, batch_id uuid, attempt integer, nonce bytea)"); // prettier-ignore
      await c.query("create temp table receipt_anchor_timestamp_events (id uuid, batch_id uuid)");
      const r = await c.query<{ id: string }>("select enqueue_anchor_timestamp($1, $2, $3)::text as id", [build.job, build.token, b]); // prettier-ignore
      id = r.rows[0]?.id ?? "";
      expect(id).not.toBe("");
      const ts = await reclaim(id);
      const i = await c.query<{ root: Buffer; open_attempt: number | null }>(
        "select root, open_attempt from anchor_timestamp_input($1, $2)",
        [ts.job, ts.token],
      );
      expect(i.rows).toEqual([{ root: (await stored(b))?.root, open_attempt: null }]);
    } finally {
      await c.query("reset role; discard temp");
      c.release();
    }
    expect(await tsJobs(b)).toEqual([{ id, status: "claimed", chain: null, due: true }]);
  });

  it("input needs a live claim of an anchor_timestamp job", async () => {
    const build = await claimed();
    const b = await batch(build);
    const j = await reclaim(await enqueue(build, b));
    expect(await refusal(input({ ...j, token: randomUUID() }))).toEqual(["55P03", null]);
    expect((await refusal(input(build)))[0]).toBe("23514");
    const send = await claimed("anchor_send", b);
    expect((await refusal(input(send)))[0]).toBe("23514");
    await q("update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1", [j.job]); // prettier-ignore
    expect(await refusal(input(j))).toEqual(["55P03", null]);
  });

  it("the TS wrappers: the job id, the input's bytes and times, and LRA12 as AnchorRefused", async () => {
    const build = await claimed();
    const [b1, b2] = [await batch(build), await batch(build)];
    const c: AnchorClaim = { jobId: build.job, claimToken: build.token };
    const id = await enqueueAnchorTimestamp(pgx.worker, c, b1);
    expect(await tsJobs(b1)).toEqual([{ id, status: "queued", chain: null, due: true }]);
    const again = await enqueueAnchorTimestamp(pgx.worker, c, b1).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(AnchorRefused);
    expect((again as AnchorRefused).refusal).toBe("anchor_timestamp_enqueue_refused");
    expect((again as AnchorRefused).detail).toBe("already_asked");
    const other = await enqueueAnchorTimestamp(pgx.worker, c, randomUUID()).catch(
      (e: unknown) => e,
    );
    expect([(other as AnchorRefused).refusal, (other as AnchorRefused).detail]).toEqual(["anchor_timestamp_enqueue_refused", "not_this_build"]); // prettier-ignore
    const gone = await enqueueAnchorTimestamp(pgx.worker, { ...c, claimToken: randomUUID() }, b2).catch((e: unknown) => e); // prettier-ignore
    expect(gone).toBeInstanceOf(AnchorDbError);
    expect((gone as AnchorDbError).code).toBe("55P03");
    // Input, with built_at at the database's microsecond.
    // Claimed through claimAnchorJobs: anchor_timestamp is a kind it hands out (0164).
    const mine = (await claimAnchorJobs(pgx.worker, 100, 600, ["anchor_timestamp"])).find((x) => x.jobId === id); // prettier-ignore
    expect([mine?.kind, mine?.batchId, mine?.chain]).toEqual(["anchor_timestamp", b1, null]);
    const j: Claim = { job: id, token: mine?.claimToken ?? "" };
    const tc: AnchorClaim = { jobId: j.job, claimToken: j.token };
    // built_at with microseconds, set as the owner with triggers off (the table is append-only).
    const cx = await pgx.adminPool.connect();
    try {
      await cx.query("begin");
      await cx.query("set local session_replication_role = replica");
      await cx.query("update receipt_anchor_batches set built_at = '2000-03-04T05:06:07.123456Z' where id = $1", [b1]); // prettier-ignore
      await cx.query("commit");
    } finally {
      cx.release();
    }
    const s = await stored(b1);
    const first = await anchorTimestampInput(pgx.worker, tc);
    expect(Buffer.from(first.root).equals(s?.root as Buffer)).toBe(true);
    expect(first.builtAt.toISOString()).toBe("2000-03-04T05:06:07.123Z");
    expect(first.builtAtMicros).toBe(952146367123456n);
    expect(first.openAttempt).toBeNull();
    const nonce = randomBytes(8);
    expect(await attempt(j, nonce)).toBe(1);
    const open = await anchorTimestampInput(pgx.worker, tc);
    expect(open.openAttempt?.attempt).toBe(1);
    expect(Buffer.from(open.openAttempt?.nonce ?? []).equals(nonce)).toBe(true);
    const bad = await anchorTimestampInput(pgx.worker, { ...tc, claimToken: randomUUID() }).catch((e: unknown) => e); // prettier-ignore
    expect(bad).toBeInstanceOf(AnchorDbError);
    expect((bad as AnchorDbError).code).toBe("55P03");
  });
});

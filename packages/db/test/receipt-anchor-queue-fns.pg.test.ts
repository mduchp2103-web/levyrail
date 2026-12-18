// REAL POSTGRES: migration 0123 (ADR-023 PR 3b-i, §3 and §6 "Jobs"): the anchor queue's owner
// functions. Only levyrail_worker calls them; the queue itself stays unreadable to every runtime
// role (0121). The queue is global and holds no tenant data; the tenant cases check that an org's
// context (A and B) gives the API role nothing either. Rows the functions do not write yet (batches,
// send and check jobs) are written here as the tables' owner.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const FNS = [
  "queue_anchor_build()",
  "claim_anchor_jobs(integer, integer, text[])",
  "finish_anchor_job(uuid, uuid)",
  "defer_anchor_job(uuid, uuid, timestamptz)",
];

type Claimed = {
  job_id: string;
  kind: string;
  batch_id: string | null;
  chain: string | null;
  claims: number;
  claim_token: string;
  /** Text through drizzle's raw query, a Date through pg: read with `new Date()`. */
  lease_until: Date | string;
};
type Job = {
  id: string;
  kind: string;
  status: string;
  run_after: Date;
  lease_until: Date | null;
  claim_token: string | null;
  claims: number;
};

describePg("receipt anchor queue functions (0123, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs = {} as Record<"A" | "B", string>;
  let day = 0;

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const asWorker = <T>(query: ReturnType<typeof sql>) => queryRows<T>(pgx.worker, query);
  const claim = (kinds: string[], limit = 10, lease = 60) =>
    asWorker<Claimed>(
      sql`select * from claim_anchor_jobs(${limit}, ${lease}, ${`{${kinds.join(",")}}`}::text[])`,
    );
  const jobRow = async (id: string) =>
    (await q<Job>(`select * from receipt_anchor_jobs where id = $1`, [id])).rows[0];
  const insertJob = async (
    kind: string,
    over: { batch?: string | null; chain?: string | null; status?: string; runAfter?: string } = {},
  ) =>
    (
      await q<{ id: string }>(
        `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
         values (gen_random_uuid(), $1, $2, $3, $4, now() + $5::interval) returning id`,
        [
          kind,
          over.batch ?? null,
          over.chain ?? null,
          over.status ?? "queued",
          over.runAfter ?? "-1 minute",
        ],
      )
    ).rows[0]?.id ?? "";
  /** A batch of a past day (or of today's cut, when `today`), with its done build job. */
  const batch = async (today = false) => {
    day += 1;
    const cut = today
      ? (
          await q<{ m: Date }>(
            `select date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' as m`,
          )
        ).rows[0]?.m
      : new Date(Date.UTC(2025, 0, 1 + day));
    const period = new Date((cut as Date).getTime() - 86_400_000).toISOString().slice(0, 10);
    const build = await insertJob("anchor_build", { status: "done" });
    return (
      (
        await q<{ id: string }>(
          `insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
           values (gen_random_uuid(), $1, $2, 16, $3, $4) returning id`,
          [period, cut, randomBytes(32), build],
        )
      ).rows[0]?.id ?? ""
    );
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) orgs[k] = await createOrg(pgx.admin, k);
  });
  afterAll(async () => {
    await pgx.close();
  });
  // Each case starts from an empty queue: jobs a batch names stay (done), the rest go.
  beforeEach(async () => {
    await q(`delete from receipt_anchor_jobs j
              where not exists (select 1 from receipt_anchor_batches b where b.build_job_id = j.id)
                and not exists (select 1 from receipt_anchor_batches b where b.id = j.batch_id)`);
    await q(
      `update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null`,
    );
  });

  it("grants: only levyrail_worker executes the four functions; the claim check is nobody's", async () => {
    const rows = (
      await q<{ fn: string; role: string; ok: boolean }>(
        `select f as fn, r as role, has_function_privilege(r, f, 'EXECUTE') as ok
           from unnest($1::text[]) f,
                unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker']) r`,
        [FNS],
      )
    ).rows;
    for (const r of rows)
      expect([r.fn, r.role, r.ok]).toEqual([r.fn, r.role, r.role === "levyrail_worker"]);
    const pub = await q<{ n: number }>(
      `select count(*)::int as n from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where p.proname in ('queue_anchor_build', 'claim_anchor_jobs', 'finish_anchor_job',
                            'defer_anchor_job', 'anchor_job_claim') and a.grantee = 0`,
    );
    expect(pub.rows[0]?.n).toBe(0);
    for (const r of ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker"])
      expect(
        (
          await q<{ ok: boolean }>(
            `select has_function_privilege($1, 'anchor_job_claim(uuid, uuid)', 'EXECUTE') as ok`,
            [r],
          )
        ).rows[0]?.ok,
      ).toBe(false);
    // Every one is SECURITY DEFINER with a pinned search_path, except the internal check.
    const defs = await q<{ name: string; definer: boolean; config: string[] | null }>(
      `select proname as name, prosecdef as definer, proconfig as config from pg_proc
        where proname in ('queue_anchor_build', 'claim_anchor_jobs', 'finish_anchor_job',
                          'defer_anchor_job', 'anchor_job_claim') order by proname`,
    );
    for (const d of defs.rows) {
      expect(d.definer).toBe(d.name !== "anchor_job_claim");
      expect(d.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
    }
  });

  it("by trying: the API role, in org A's or B's context or none, calls none of them", async () => {
    const id = await insertJob("anchor_build");
    for (const ctx of [orgs.A, orgs.B, null]) {
      const run = (query: ReturnType<typeof sql>) =>
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query));
      await expectDbError(run(sql`select queue_anchor_build()`), /permission denied/);
      await expectDbError(
        run(sql`select * from claim_anchor_jobs(1, 60, array['anchor_build'])`),
        /permission denied/,
      );
      await expectDbError(
        run(sql`select finish_anchor_job(${id}, ${randomUUID()})`),
        /permission denied/,
      );
      await expectDbError(
        run(sql`select defer_anchor_job(${id}, ${randomUUID()}, now() + interval '1 hour')`),
        /permission denied/,
      );
      await expectDbError(
        run(sql`select anchor_job_claim(${id}, ${randomUUID()})`),
        /permission denied/,
      );
      await expectDbError(run(sql`select count(*) from receipt_anchor_jobs`), /permission denied/);
    }
    expect((await jobRow(id))?.status).toBe("queued");
  });

  it("queue_anchor_build: one build, due at 00:15 UTC today, or tomorrow once today's batch is cut", async () => {
    const [{ m: midnight } = { m: new Date(0) }] = (
      await q<{ m: Date }>(
        `select date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' as m`,
      )
    ).rows;
    const [{ id } = { id: null }] = await asWorker<{ id: string | null }>(
      sql`select queue_anchor_build() as id`,
    );
    expect(id).not.toBeNull();
    const row = await jobRow(id ?? "");
    expect(row?.kind).toBe("anchor_build");
    expect(row?.status).toBe("queued");
    expect(row?.run_after.getTime()).toBe(midnight.getTime() + 15 * 60_000);
    // Queued or claimed: no second one.
    expect(await asWorker<{ id: string | null }>(sql`select queue_anchor_build() as id`)).toEqual([
      { id: null },
    ]);
    await q(
      `update receipt_anchor_jobs set status = 'claimed', lease_until = now() + interval '1 minute',
               claim_token = gen_random_uuid() where id = $1`,
      [id],
    );
    expect(await asWorker<{ id: string | null }>(sql`select queue_anchor_build() as id`)).toEqual([
      { id: null },
    ]);
    // Done, and today's batch cut: the next is tomorrow's.
    await q(
      `update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where id = $1`,
      [id],
    );
    await batch(true);
    const [{ id: next } = { id: null }] = await asWorker<{ id: string | null }>(
      sql`select queue_anchor_build() as id`,
    );
    expect((await jobRow(next ?? ""))?.run_after.getTime()).toBe(
      midnight.getTime() + 86_400_000 + 15 * 60_000,
    );
    const queued = await q<{ n: number }>(
      `select count(*)::int as n from receipt_anchor_jobs where kind = 'anchor_build' and status in ('queued', 'claimed')`,
    );
    expect(queued.rows[0]?.n).toBe(1);
  });

  it("claim: only due jobs of the kinds asked, oldest first, a token and a lease each; a live claim is not handed out again", async () => {
    const b = await batch();
    // Inserted later-due first, so only the ORDER BY puts the send before the check.
    const check = await insertJob("anchor_check", {
      batch: b,
      chain: SOLANA,
      runAfter: "-1 minute",
    });
    const send = await insertJob("anchor_send", { batch: b, chain: BASE, runAfter: "-2 minutes" });
    // Not due (another batch: one queued job per (batch, chain), whatever its kind).
    await insertJob("anchor_send", { batch: await batch(), chain: SOLANA, runAfter: "1 hour" });
    await insertJob("anchor_build"); // another kind
    const got = await claim(["anchor_send", "anchor_check"]);
    expect(got.map((g) => g.job_id)).toEqual([send, check]);
    expect(got.map((g) => [g.kind, g.batch_id, g.chain, g.claims])).toEqual([
      ["anchor_send", b, BASE, 1],
      ["anchor_check", b, SOLANA, 1],
    ]);
    expect(new Set(got.map((g) => g.claim_token)).size).toBe(2);
    const now = (await q<{ t: Date }>(`select clock_timestamp() as t`)).rows[0]?.t.getTime() ?? 0;
    for (const g of got) {
      const row = await jobRow(g.job_id);
      expect([row?.status, row?.claim_token, row?.lease_until?.getTime()]).toEqual([
        "claimed",
        g.claim_token,
        new Date(g.lease_until).getTime(),
      ]);
      expect(new Date(g.lease_until).getTime() - now).toBeGreaterThan(55_000);
      expect(new Date(g.lease_until).getTime() - now).toBeLessThanOrEqual(60_000);
    }
    expect(await claim(["anchor_send", "anchor_check"])).toEqual([]);
    // The limit.
    const b3 = await batch();
    const many = [BASE, SOLANA].map((c) => insertJob("anchor_check", { batch: b3, chain: c }));
    await Promise.all(many);
    expect(await claim(["anchor_check"], 1)).toHaveLength(1);
  });

  it("claim: a job whose lease ended goes out again with a new token; the old token is refused (55P03)", async () => {
    const b = await batch();
    const id = await insertJob("anchor_send", { batch: b, chain: BASE });
    const [first] = await claim(["anchor_send"]);
    await q(
      `update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1`,
      [id],
    );
    const [second] = await claim(["anchor_send"]);
    expect(second?.job_id).toBe(id);
    expect(second?.claims).toBe(2);
    expect(second?.claim_token).not.toBe(first?.claim_token);
    await expectDbError(
      asWorker(sql`select finish_anchor_job(${id}, ${first?.claim_token ?? ""}::uuid)`),
      /not a live claim/,
    );
    expect((await jobRow(id))?.status).toBe("claimed");
  });

  it("claim: a row another transaction holds is skipped, never waited for", async () => {
    const b = await batch();
    const held = await insertJob("anchor_send", { batch: b, chain: BASE, runAfter: "-2 minutes" });
    const free = await insertJob("anchor_send", { batch: b, chain: SOLANA });
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select 1 from receipt_anchor_jobs where id = $1 for update", [held]);
      const got = await claim(["anchor_send"]);
      expect(got.map((g) => g.job_id)).toEqual([free]);
    } finally {
      await c.query("rollback");
      c.release();
    }
    expect((await claim(["anchor_send"])).map((g) => g.job_id)).toEqual([held]);
  });

  it("claim refuses a limit, lease or kind outside its bounds", async () => {
    for (const [limit, lease, kinds] of [
      [0, 60, ["anchor_send"]],
      [101, 60, ["anchor_send"]],
      [1, 0, ["anchor_send"]],
      [1, 3601, ["anchor_send"]],
      [1, 60, []],
      [1, 60, ["dispatch"]],
      [1, 60, ["anchor_send", "receipt_sign"]],
    ] as const)
      await expectDbError(claim([...kinds], limit, lease), /known kinds only/);
    await expectDbError(
      asWorker(sql`select * from claim_anchor_jobs(1, 60, array['anchor_send', null]::text[])`),
      /known kinds only/,
    );
  });

  it("finish: only with the live token; then the job is done and no token works", async () => {
    const b = await batch();
    const id = await insertJob("anchor_check", { batch: b, chain: BASE });
    const [c] = await claim(["anchor_check"]);
    for (const token of [randomUUID(), null])
      await expectDbError(
        asWorker(sql`select finish_anchor_job(${id}, ${token}::uuid)`),
        /not a live claim/,
      );
    await expectDbError(
      asWorker(sql`select finish_anchor_job(${randomUUID()}, ${c?.claim_token ?? ""}::uuid)`),
      /not a live claim/,
    );
    await asWorker(sql`select finish_anchor_job(${id}, ${c?.claim_token ?? ""}::uuid)`);
    const row = await jobRow(id);
    expect([row?.status, row?.lease_until, row?.claim_token]).toEqual(["done", null, null]);
    await expectDbError(
      asWorker(sql`select finish_anchor_job(${id}, ${c?.claim_token ?? ""}::uuid)`),
      /not a live claim/,
    );
    // A lease that ended refuses its own token too.
    const id2 = await insertJob("anchor_check", { batch: b, chain: SOLANA });
    const [c2] = await claim(["anchor_check"]);
    await q(
      `update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1`,
      [id2],
    );
    await expectDbError(
      asWorker(sql`select finish_anchor_job(${id2}, ${c2?.claim_token ?? ""}::uuid)`),
      /not a live claim/,
    );
  });

  it("defer: back to queued with a later run_after in the next 7 days, or done when an equal job is queued", async () => {
    const b = await batch();
    const id = await insertJob("anchor_send", { batch: b, chain: BASE });
    const [c] = await claim(["anchor_send"]);
    const token = c?.claim_token ?? "";
    for (const at of ["-1 second", "7 days 1 minute"])
      await expectDbError(
        asWorker(sql`select defer_anchor_job(${id}, ${token}::uuid, now() + ${at}::interval)`),
        /in the next 7 days/,
      );
    await expectDbError(
      asWorker(sql`select defer_anchor_job(${id}, ${token}::uuid, null)`),
      /in the next 7 days/,
    );
    await expectDbError(
      asWorker(
        sql`select defer_anchor_job(${id}, ${randomUUID()}::uuid, now() + interval '1 hour')`,
      ),
      /not a live claim/,
    );
    expect(
      await asWorker<{ r: string }>(
        sql`select defer_anchor_job(${id}, ${token}::uuid, now() + interval '1 hour') as r`,
      ),
    ).toEqual([{ r: "deferred" }]);
    const row = await jobRow(id);
    expect([row?.status, row?.lease_until, row?.claim_token]).toEqual(["queued", null, null]);
    const ahead = (row?.run_after.getTime() ?? 0) - Date.now();
    expect(ahead).toBeGreaterThan(55 * 60_000);
    expect(await claim(["anchor_send"])).toEqual([]);
    // An equal job queued meanwhile: the deferred one ends as done instead.
    await q(
      `update receipt_anchor_jobs set run_after = now() - interval '1 second' where id = $1`,
      [id],
    );
    const [again] = await claim(["anchor_send"]);
    const other = await insertJob("anchor_send", { batch: b, chain: BASE, runAfter: "5 minutes" });
    expect(
      await asWorker<{ r: string }>(
        sql`select defer_anchor_job(${id}, ${again?.claim_token ?? ""}::uuid, now() + interval '1 hour') as r`,
      ),
    ).toEqual([{ r: "done" }]);
    expect((await jobRow(id))?.status).toBe("done");
    expect((await jobRow(other))?.status).toBe("queued");
  });

  it("defer: a queued job of the other kind on the same (batch, chain) also ends the deferred one as done, both ways", async () => {
    for (const [mine, theirs] of [
      ["anchor_send", "anchor_check"],
      ["anchor_check", "anchor_send"],
    ] as const) {
      const b = await batch();
      const id = await insertJob(mine, { batch: b, chain: BASE });
      const [c] = await claim([mine]);
      const other = await insertJob(theirs, { batch: b, chain: BASE, runAfter: "5 minutes" });
      expect(
        await asWorker<{ r: string }>(
          sql`select defer_anchor_job(${id}, ${c?.claim_token ?? ""}::uuid, now() + interval '1 hour') as r`,
        ),
      ).toEqual([{ r: "done" }]);
      expect([mine, (await jobRow(id))?.status, (await jobRow(other))?.status]).toEqual([
        mine,
        "done",
        "queued",
      ]);
    }
  });
});

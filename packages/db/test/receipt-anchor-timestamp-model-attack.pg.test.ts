// REAL POSTGRES, attack file for ADR-035 PR 2 (0164, 0165): the timestamp of a batch's root as a
// state machine. Seeded random walks of 400 steps over five batches (two of them with their attempts'
// requested_at moved 15 minutes ahead, so the lower end of the genTime window can be reached): record an
// attempt, settle the open one (stamped; stamped with a genTime before the batch was built, 11 minutes
// ahead of the clock, or before the window of a late attempt; stamped with a token that lacks the imprint of
// the batch's root or holds another batch's; unknown; rejected), settle the wrong attempt, start an ops
// series, and use a claim that is no longer live. A small model of the rules in the header of 0164 predicts
// every answer; the database must agree, and a refused call must write nothing (a snapshot of every row of
// the batches is equal before and after).
// Not here (see receipt-anchor-timestamps.pg.test.ts): LRA11 and the takeover by another job after 60 s, the
// lost-reply record, LRA13 no_batch, a dead claim on settle. The walk revives `done` jobs with a fresh claim
// (the real queue never does) only to reach the refusals that come after the claim check. A genTime is taken
// from the database clock, so the window is not shifted by a clock difference.
// After every step: at most one stamped row per batch, events counted 1..k without a gap, the
// batch's latest event is the model's state, and a failure (five attempts of a series settled
// without a token) is never turned into success except by a new ops series.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

// A stamped settle is refused (the attempt stays open) when its genTime is outside the window (before the
// batch was built, more than 10 minutes ahead of the database clock) or its token lacks the imprint of this batch's root.
const REFUSED_KINDS = [
  "stamped_early",
  "stamped_floor_early",
  "stamped_exact_early",
  "stamped_stale_early",
  "stamped_future",
  "stamped_no_imprint",
  "stamped_other_imprint",
];
const TSA = "CN=Example Qualified TSA 01,O=Example,C=EU";
const REJECTED = ["tsa_refused", "malformed_token", "imprint_mismatch", "nonce_mismatch",
  "policy_mismatch", "time_out_of_range", "bad_signature", "untrusted_tsa"]; // prettier-ignore

/** mulberry32: a seeded generator, so a failure is reproduced by its seed and step. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const codeOf = (err: unknown): string => {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "error";
};

/** The answer of a call, or the SQLSTATE of its refusal. */
const answer = async (p: Promise<unknown>): Promise<string> => {
  try {
    return String(await p);
  } catch (err) {
    return codeOf(err);
  }
};

/**
 * The model of the genTime and token rules: which stamped settles the database refuses. For a skewed batch
 * (the attempt's requested_at is 15 minutes ahead) the window is [requested_at - 10 min, clock + 10 min]
 * = [clock + 5 min, clock + 10 min]: only requested_at - 9 min lies inside. For an ordinary one the window
 * starts at built_at, which is before every genTime of the walk except requested_at - 9 min.
 */
function refusedKind(m: { skewed: boolean }, kind: string): boolean {
  if (!kind.startsWith("stamped")) return false;
  if (REFUSED_KINDS.includes(kind)) return true;
  return m.skewed ? kind !== "stamped_stale_ok" : kind === "stamped_stale_ok";
}

type Att = { n: number; outcome: null | "stamped" | "unknown" | "rejected"; by: "worker" | "ops" };
type Model = {
  id: string;
  root: Buffer;
  skewed: boolean; // each attempt's requested_at is moved 15 minutes ahead (see skew), so the genTime window starts at requested_at - 10 minutes, later than built_at
  job: string;
  token: string;
  attempts: Att[];
  seriesStart: number; // index in attempts of the first attempt of the current series
  events: { state: string; attempt: number; by: string }[];
  stamped: boolean;
};

describePg("ADR-035 timestamp state machine, random walk against a model (real Postgres)", () => {
  let pgx: FreshPostgres;
  const total = {
    failed: 0,
    manual: 0,
    stamped: 0,
    lra08: 0, // record on a stamped batch
    lra09: 0, // record with an attempt open
    lra10: 0, // record after five attempts of a series
    lra13: 0, // manual without a failure
    lra14: 0, // settle outside the genTime window
    imprint: 0, // settle without this batch's imprint
    notOpen: 0, // settle of an attempt that is not the open one
    staleOk: 0, // accepted stamp whose genTime is the window's lower end of a skewed batch
    opsSettle: 0, // accepted settle inside an ops series
    opsStamp: 0, // accepted stamp inside an ops series
    pending: 0,
    ended: 0,
  };
  const q = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);

  const roots: Buffer[] = [];
  const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();
  let day = 0;
  const newBatch = async (skewed = false): Promise<Model> => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const root = randomBytes(32);
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
      [new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10), cut, root],
    );
    const id = r.rows[0]?.id ?? "";
    roots.push(root);
    const m: Model = {
      id,
      root,
      skewed,
      job: "",
      token: "",
      attempts: [],
      seriesStart: 0,
      events: [],
      stamped: false,
    };
    await claimNewJob(m);
    return m;
  };
  /** A new anchor_timestamp job row, claimed (as claim_anchor_jobs would hand it out). */
  const claimNewJob = async (m: Model) => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), 'anchor_timestamp', $1, null, 'claimed', now(), now() + interval '10 minutes', $2, 1)
       returning id`,
      [m.id, token],
    );
    m.job = r.rows[0]?.id ?? "";
    m.token = token;
  };
  /** The job claimed again with a fresh token, whatever its status (a lease that ran out, a retry). */
  const reclaim = async (m: Model) => {
    const token = randomUUID();
    await q(
      `update receipt_anchor_jobs set status = 'claimed', run_after = now(), claim_token = $2,
              lease_until = now() + interval '10 minutes', claims = claims + 1 where id = $1`,
      [m.job, token],
    );
    m.token = token;
  };

  const snapshot = async (ids: string[]) =>
    JSON.stringify(
      (
        await q(
          `select 'a' as t, batch_id::text, attempt::text as k, coalesce(outcome, '') as v1,
                  coalesce(reason, '') as v2, made_by as v3, (token is not null)::text as v4
             from receipt_anchor_timestamps where batch_id = any($1::uuid[])
           union all
           select 'e', batch_id::text, seq::text, state, attempt::text, made_by, ''
             from receipt_anchor_timestamp_events where batch_id = any($1::uuid[])
           union all
           select 'j', batch_id::text, id::text, status, kind, '', ''
             from receipt_anchor_jobs where batch_id = any($1::uuid[]) and kind = 'anchor_timestamp'
           order by 1, 2, 3`,
          [ids],
        )
      ).rows,
    );

  const record = (m: Model, token: string) =>
    queryRows<{ n: number }>(
      pgx.worker,
      sql`select record_anchor_timestamp_attempt(${m.job}::uuid, ${token}::uuid, ${randomBytes(8)}) as n`,
    ).then((r) => r[0]?.n);
  let edge = {
    stamped_floor_ok: "",
    stamped_floor_early: "",
    stamped_exact_ok: "",
    stamped_exact_early: "",
    stamped_stale_ok: "",
    stamped_stale_early: "",
    now: "",
    future: "",
  };
  /** What the last settle sent, to compare with the stored row. */
  let sent: { token: Buffer | null; gen: string | null; reason: string | null } = {
    token: null,
    gen: null,
    reason: null,
  };
  const settle = (m: Model, token: string, n: number, kind: string, rej: number) => {
    const stamped = kind.startsWith("stamped");
    const outcome = stamped ? "stamped" : kind === "rejected" ? "rejected" : "unknown";
    const reason = kind === "rejected" ? REJECTED[rej % REJECTED.length] : kind === "unknown" ? "network" : null; // prettier-ignore
    const gen =
      kind === "stamped" || kind === "stamped_no_imprint" || kind === "stamped_other_imprint"
        ? edge.now
        : kind === "stamped_early"
          ? "2000-01-01T00:00:00Z"
          : kind === "stamped_future"
            ? edge.future
            : kind.startsWith("stamped_")
              ? edge[kind as keyof typeof edge]
              : null;
    // A token that holds sha256 of the root it stamps (a real token holds the imprint of the request).
    const other = roots.find((r) => !r.equals(m.root)) ?? randomBytes(32);
    const imprint = kind === "stamped_other_imprint" ? sha256(other) : sha256(m.root);
    const tokenBytes = !stamped
      ? null
      : kind === "stamped_no_imprint"
        ? randomBytes(300)
        : Buffer.concat([randomBytes(130), imprint, randomBytes(130)]);
    sent = { token: tokenBytes, gen: gen ?? null, reason: reason ?? null };
    return queryRows<{ s: string }>(
      pgx.worker,
      sql`select settle_anchor_timestamp(${m.job}::uuid, ${token}::uuid, ${n}::integer, ${outcome},
            ${reason}, ${tokenBytes}::bytea, ${gen}::timestamptz,
            ${stamped ? TSA : null}) as s`,
    ).then((r) => r[0]?.s);
  };
  const manual = (id: string) =>
    pgx.admin
      .transaction(async (tx) => {
        await tx.execute(sql.raw("set local role levyrail_ops"));
        return queryRows<{ id: string }>(tx, sql`select record_anchor_timestamp_manual(${id}::uuid)::text as id`); // prettier-ignore
      })
      .then((r) => r[0]?.id ?? "");

  /** genTime strings at the edges of §3.3 6: without a fraction it is compared with built_at to the
   *  second, with one with built_at itself (to the microsecond). */
  const edges = async (id: string) => {
    const r = await q<Record<string, string>>(
      `select to_char(date_trunc('second', built_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as floor_ok,
              to_char((date_trunc('second', built_at) - interval '1 second') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as floor_early,
              to_char(built_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exact_ok,
              to_char((built_at - (case when (extract(microseconds from built_at)::bigint % 1000000) = 1 then 2 else 1 end) * interval '1 microsecond') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exact_early,
              to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as db_now,
              to_char((clock_timestamp() + interval '11 minutes') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as db_future,
              to_char((coalesce(a.requested_at, now()) - interval '9 minutes') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as stale_ok,
              to_char((coalesce(a.requested_at, now()) - interval '11 minutes') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as stale_early
         from receipt_anchor_batches b
         left join lateral (select requested_at from receipt_anchor_timestamps t where t.batch_id = b.id order by attempt desc limit 1) a on true
        where b.id = $1`,
      [id],
    );
    const x = r.rows[0] ?? {};
    return {
      stamped_floor_ok: x.floor_ok ?? "",
      stamped_floor_early: x.floor_early ?? "",
      stamped_exact_ok: x.exact_ok ?? "",
      stamped_exact_early: x.exact_early ?? "",
      stamped_stale_ok: x.stale_ok ?? "",
      stamped_stale_early: x.stale_early ?? "",
      now: x.db_now ?? "",
      future: x.db_future ?? "",
    };
  };
  /**
   * Moves the open attempt's requested_at 15 minutes ahead (its guard trigger is off for the update; no
   * writer can do this, and the walk cannot wait 10 minutes for a batch to age) so that the lower end of the
   * genTime window, requested_at - 10 minutes, is later than built_at and can be reached.
   */
  const skew = async (m: Model) => {
    await q("alter table receipt_anchor_timestamps disable trigger user");
    try {
      await q(
        `update receipt_anchor_timestamps set requested_at = requested_at + interval '15 minutes'
          where batch_id = $1 and outcome is null`,
        [m.id],
      );
    } finally {
      await q("alter table receipt_anchor_timestamps enable trigger user");
    }
  };
  const inSeries = (m: Model) => m.attempts.length - m.seriesStart;
  const open = (m: Model) => m.attempts.at(-1)?.outcome === null;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const walk = async (seed: number) => {
    {
      const rand = rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
      const ms = [
        await newBatch(),
        await newBatch(),
        await newBatch(),
        await newBatch(true),
        await newBatch(true),
      ];
      const ids = ms.map((m) => m.id);
      const stats = { record: 0, settle: 0, refused: 0, stamped: 0, failed: 0, manual: 0 };

      for (let step = 0; step < 400; step++) {
        const m = pick(ms);
        const at = `seed ${seed} step ${step} batch ${ms.indexOf(m)}`;
        const op = pick([
          "record",
          "record",
          "settle",
          "settle",
          "settle_wrong",
          "manual",
          "stale",
        ] as const);

        if (op === "record" || op === "settle" || op === "settle_wrong") await reclaim(m);
        const before = await snapshot(ids);
        let refused = false;
        if (op === "record" || op === "stale") {
          if (op === "stale") {
            // a token that is not the live claim of the job
            expect(await answer(record(m, randomUUID())), at).toBe("55P03");
            expect(await snapshot(ids), at).toBe(before);
            continue;
          }
          const model: "stamped" | "open" | "done" | "ok" = m.stamped
            ? "stamped"
            : open(m)
              ? "open"
              : inSeries(m) >= 5
                ? "done"
                : "ok";
          stats.record++;
          if (model === "ok") {
            const n = await record(m, m.token);
            if (m.skewed) await skew(m);
            const next = (m.attempts.at(-1)?.n ?? 0) + 1;
            expect(n, at).toBe(next);
            m.attempts.push({
              n: next,
              outcome: null,
              by: m.events.some((e) => e.by === "ops") ? "ops" : "worker",
            });
          } else {
            const expectCode = model === "stamped" ? "LRA08" : model === "open" ? "LRA09" : "LRA10";
            const code = await answer(record(m, m.token));
            expect(code, at).toBe(expectCode);
            if (expectCode === "LRA08") total.lra08++;
            if (expectCode === "LRA09") total.lra09++;
            if (expectCode === "LRA10") total.lra10++;
            refused = true;
          }
        } else if (op === "manual") {
          const failed = m.events.at(-1)?.state === "failed";
          const res = await answer(manual(m.id));
          if (failed) {
            expect(res, at).toMatch(/^[0-9a-f-]{36}$/);
            m.events.push({ state: "pending", attempt: m.attempts.at(-1)?.n ?? 0, by: "ops" });
            m.seriesStart = m.attempts.length;
            m.job = res;
            stats.manual++;
            await claimExisting(m);
          } else {
            expect(res, at).toBe("LRA13");
            total.lra13++;
            refused = true;
          }
        } else {
          // settle: the open attempt or a wrong one, with a random outcome
          const kind = pick([
            "stamped",
            "stamped_early",
            "stamped_floor_ok",
            "stamped_floor_early",
            "stamped_exact_ok",
            "stamped_exact_early",
            "stamped_stale_ok",
            "stamped_stale_ok",
            "stamped_stale_early",
            "stamped_future",
            "stamped_no_imprint",
            "stamped_other_imprint",
            "unknown",
            "unknown",
            "unknown",
            "unknown",
            "rejected",
            "rejected",
            "rejected",
          ] as const);
          const lastN = m.attempts.at(-1)?.n ?? 0;
          const wrong = op === "settle_wrong";
          const n = wrong ? pick([lastN + 1, lastN + 2, Math.max(lastN - 1, 0), 0, -1]) : lastN;
          const legit = !wrong && open(m);
          stats.settle++;
          edge = await edges(m.id);
          const res = await answer(settle(m, m.token, n, kind, Math.floor(rand() * 1000)));
          if (legit && !refusedKind(m, kind)) {
            const att = m.attempts.at(-1);
            if (!att) throw new Error("no attempt");
            const state = kind.startsWith("stamped")
              ? "stamped"
              : inSeries(m) >= 5
                ? "failed"
                : "pending";
            expect(res, at).toBe(state);
            const inOps = m.events.some((e) => e.by === "ops");
            att.outcome = kind.startsWith("stamped")
              ? "stamped"
              : kind === "rejected"
                ? "rejected"
                : "unknown";
            m.events.push({
              state,
              attempt: att.n,
              by: "worker", // settle always writes worker; only the start of an ops series is ops
            });
            if (state === "pending") {
              // the same job is deferred 5, 15, 60, then 240 minutes by the attempt's place in its series
              const want = [5, 15, 60, 240][Math.min(inSeries(m), 4) - 1] ?? 240;
              const d = await q<{ s: number }>(
                "select extract(epoch from (run_after - clock_timestamp()))::float8 as s from receipt_anchor_jobs where id = $1",
                [m.job],
              );
              const secs = Number(d.rows[0]?.s);
              expect(secs, `${at}: the retry is ${want} minutes away`).toBeGreaterThan(
                want * 60 - 20,
              );
              expect(secs, `${at}: the retry is ${want} minutes away`).toBeLessThan(want * 60 + 5);
            }
            // the stored row and the job are what was sent and what the state says
            const row = await q<{
              outcome: string;
              reason: string | null;
              token_sha256: Buffer | null;
              tsa: string | null;
              same_gen: boolean | null;
            }>(
              `select outcome, reason, token_sha256, tsa, (gen_time = $3::timestamptz) as same_gen
                 from receipt_anchor_timestamps where batch_id = $1 and attempt = $2`,
              [m.id, att.n, sent.gen],
            );
            const r0 = row.rows[0];
            expect(r0?.outcome, `${at}: stored outcome`).toBe(att.outcome);
            expect(r0?.reason ?? null, `${at}: stored reason`).toBe(sent.reason);
            if (att.outcome === "stamped") {
              expect(r0?.token_sha256?.toString("hex"), `${at}: stored token hash`).toBe(
                sent.token ? sha256(sent.token).toString("hex") : undefined,
              );
              expect(r0?.tsa, `${at}: stored tsa`).toBe(TSA);
              expect(r0?.same_gen, `${at}: stored gen_time`).toBe(true);
            } else {
              expect(r0?.token_sha256 ?? null, `${at}: no token stored`).toBeNull();
              expect(r0?.same_gen ?? null, `${at}: no gen_time stored`).toBeNull();
            }
            const job = await q<{ status: string }>(
              "select status from receipt_anchor_jobs where id = $1",
              [m.job],
            );
            expect(job.rows[0]?.status, `${at}: the job after a ${state} settle`).toBe(
              state === "pending" ? "queued" : "done",
            );
            if (state === "pending") total.pending++;
            else total.ended++;
            if (inOps) total.opsSettle++;
            if (state === "stamped") {
              if (inOps) total.opsStamp++;
              if (kind === "stamped_stale_ok") total.staleOk++;
              m.stamped = true;
              stats.stamped++;
            }
            if (state === "failed") stats.failed++;
          } else {
            // A wrong attempt or none open, and a token without this batch's imprint, are check_violation;
            // a genTime outside the window is LRA14 (the worker settles that one rejected, time_out_of_range,
            // and nothing else): the code is the model's too, and nothing is written.
            const code =
              !legit || kind === "stamped_no_imprint" || kind === "stamped_other_imprint"
                ? "23514"
                : "LRA14";
            expect(res, `${at}: ${op} ${kind} n=${n}`).toBe(code);
            if (code === "LRA14") total.lra14++;
            else if (!legit) total.notOpen++;
            else total.imprint++;
            refused = true;
          }
        }
        if (refused) {
          stats.refused++;
          expect(await snapshot(ids), `${at}: a refused call wrote something`).toBe(before);
        }
        await check(ms, at);
      }
      total.failed += stats.failed;
      total.manual += stats.manual;
      total.stamped += stats.stamped;
      expect(stats.record).toBeGreaterThan(40);
      expect(stats.settle).toBeGreaterThan(40);
      expect(stats.refused).toBeGreaterThan(20);
      // no batch has more than one stamped row, whatever happened
      const stamped = await q<{ n: number }>(
        "select count(*)::int as n from (select batch_id from receipt_anchor_timestamps where outcome = 'stamped' group by 1 having count(*) > 1) x",
      );
      expect(stamped.rows[0]?.n).toBe(0);
    }
  };

  it("three seeded walks: the database agrees with the model, a refusal writes nothing, and every branch was reached", async () => {
    for (const seed of [20261225, 7, 1234567]) await walk(seed);
    // every branch the model names was reached, not only the walk's length (a seed that no longer reaches one fails here)
    for (const [name, n] of Object.entries(total)) expect(n, name).toBeGreaterThan(0);
  }, 900_000);

  /** After an ops series the new job is queued, not claimed: claim it as the worker's pass would. */
  const claimExisting = async (m: Model) => {
    const token = randomUUID();
    await q(
      `update receipt_anchor_jobs set status = 'claimed', lease_until = now() + interval '10 minutes',
              claim_token = $2, claims = claims + 1 where id = $1 and status = 'queued'`,
      [m.job, token],
    );
    m.token = token;
  };

  const check = async (ms: Model[], at: string) => {
    for (const m of ms) {
      const a = await q<{ attempt: number; outcome: string | null; made_by: string }>(
        "select attempt, outcome, made_by from receipt_anchor_timestamps where batch_id = $1 order by attempt",
        [m.id],
      );
      expect(
        a.rows.map((r) => [r.attempt, r.outcome, r.made_by]),
        `${at}: attempts`,
      ).toEqual(m.attempts.map((x) => [x.n, x.outcome, x.by]));
      const e = await q<{ seq: number; state: string; attempt: number; made_by: string }>(
        "select seq, state, attempt, made_by from receipt_anchor_timestamp_events where batch_id = $1 order by seq",
        [m.id],
      );
      expect(
        e.rows.map((r) => r.seq),
        `${at}: seq has no gap`,
      ).toEqual(m.events.map((_, i) => i + 1));
      expect(e.rows.map((r) => [r.state, r.attempt, r.made_by]), `${at}: events`).toEqual(m.events.map((x) => [x.state, x.attempt, x.by])); // prettier-ignore
      const stampedRows = a.rows.filter((r) => r.outcome === "stamped").length;
      expect(stampedRows, `${at}: stamped rows`).toBe(m.stamped ? 1 : 0);
    }
  };
});

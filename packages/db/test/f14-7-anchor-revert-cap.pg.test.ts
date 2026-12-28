// REAL POSTGRES: migration 0197 (round 2 finding F14-7, ADR-023 §6.1). A reverted Base anchor
// queued a new send at once, with no cap, so a batch whose transaction keeps reverting paid a fee
// on every pass. Now after the first two reverted attempts of a (batch, chain) a new send goes at
// once, as before; after the third and every later one it waits 24 hours: at most one fee a day
// from then on, as for a failed Solana anchor (#1578). The anchor tables are global and hold no tenant
// data (receipt-anchor-state-fns.pg.test.ts checks that an org's context gives the API role
// nothing); two batches show that one batch's count never delays another's.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");
const evm = () => `0x${hex(20)}`;

describePg("F14-7: a Base anchor that keeps reverting (0197, real Postgres)", () => {
  let pgx: FreshPostgres;
  let day = 0;

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const batch = async () => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
      [new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10), cut, randomBytes(32)],
    );
    return r.rows[0]?.id ?? "";
  };
  /** A claimed job of `kind` on (batch, chain), with its token. */
  const claimed = async (b: string, chain: string, kind = "anchor_send") => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $1, $2, $3, 'claimed', now(), now() + interval '10 minutes', $4, 1)
       returning id`,
      [kind, b, chain, token],
    );
    return { job: r.rows[0]?.id ?? "", token };
  };
  type Tx = { from: string; nonce?: bigint | null; finalized?: bigint | null; txId?: string };
  const attempt = (j: { job: string; token: string }, chain: string, t: Tx) => {
    const solana = chain.startsWith("solana:");
    return queryRows<{ id: string }>(
      pgx.worker,
      sql`select record_anchor_attempt(${j.job}::uuid, ${j.token}::uuid, ${t.from},
            ${randomBytes(120)}, ${t.txId ?? (solana ? b58(88) : `0x${hex(32)}`)},
            ${t.nonce === undefined || t.nonce === null ? null : t.nonce.toString()}::bigint,
            ${t.finalized === undefined || t.finalized === null ? null : t.finalized.toString()}::bigint,
            ${solana ? b58(44) : null}, ${solana ? "1000" : null}::bigint) as id`,
    ).then((r) => r[0]?.id ?? "");
  };
  type Job = { job: string; token: string };
  type St = {
    state: string;
    reason?: string | null;
    attempt?: string | null;
    from?: string | null;
    sent?: boolean | null;
    evidence?: Record<string, unknown> | null;
    fee?: bigint | null;
  };
  /**
   * The reads of anchored and a reverted failed are of the named attempt's transaction: unless a
   * case sets `tx_id` itself (to test it), the evidence carries the attempt's own.
   */
  const bound = async (s: St) => {
    const e = s.evidence;
    if (e === undefined || e === null || typeof e !== "object" || "tx_id" in e) return e;
    if (s.attempt === undefined || s.attempt === null) return e;
    if (!(s.state === "anchored" || (s.state === "failed" && (s.reason ?? null) === null)))
      return e;
    const r = await q<{ tx_id: string }>(
      "select tx_id from receipt_anchor_attempts where id = $1",
      [s.attempt],
    );
    return { ...e, tx_id: r.rows[0]?.tx_id };
  };
  const record = async (j: Job, s: St) => {
    const evidence = await bound(s);
    return queryRows<{ seq: number }>(
      pgx.worker,
      sql`select record_anchor_state(${j.job}::uuid, ${j.token}::uuid, ${s.state}, ${s.reason ?? null},
            ${s.attempt ?? null}::uuid, ${s.from ?? null}, ${s.sent ?? null}::boolean,
            ${evidence === undefined || evidence === null ? null : JSON.stringify(evidence)}::jsonb,
            ${s.fee === undefined || s.fee === null ? null : s.fee.toString()}::bigint) as seq`,
    ).then((r) => r[0]?.seq);
  };
  /** The jobs of (batch, chain): kind, status and whole minutes until run_after. */
  const jobs = async (b: string, chain: string) =>
    (
      await q<{ kind: string; status: string; mins: number }>(
        `select kind, status, round(extract(epoch from run_after - clock_timestamp()) / 60)::int as mins
           from receipt_anchor_jobs where batch_id = $1 and chain = $2 order by created_at, kind`,
        [b, chain],
      )
    ).rows.map((r) => [r.kind, r.status, r.status === "queued" ? Math.max(r.mins, 0) : null]);

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const READS = { block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore
  const REVERTED = { block: 12, block_hash: `0x${"ab".repeat(32)}`, ...READS, receipt_status: 0 };
  const done = (b: string, kind: string) =>
    q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = $2 and status = 'queued'", [b, kind]); // prettier-ignore
  /** One more pass on batch `b`: a send of nonce `n`, sent, checked, reverted. The minutes the next send waits. */
  const revertOnce = async (b: string, from: string, n: bigint) => {
    await done(b, "anchor_send");
    const send = await claimed(b, BASE);
    const id = await attempt(send, BASE, { from, nonce: n, finalized: n });
    await record(send, { state: "sent", attempt: id, sent: true });
    await done(b, "anchor_check");
    const check = await claimed(b, BASE, "anchor_check");
    await record(check, { state: "failed", attempt: id, evidence: REVERTED, fee: 21000n });
    const next = (await jobs(b, BASE)).filter((j) => j[0] === "anchor_send" && j[1] === "queued");
    expect(next).toHaveLength(1);
    return next[0]?.[2];
  };

  it("the first two reverts send again at once; the third waits 24 hours", async () => {
    const from = evm();
    const b = await batch();
    expect(await revertOnce(b, from, 0n)).toBe(0);
    expect(await revertOnce(b, from, 1n)).toBe(0);
    expect(await revertOnce(b, from, 2n)).toBe(24 * 60);
  });

  it("another batch's reverts never delay this batch's", async () => {
    const from = evm();
    const b1 = await batch();
    const b2 = await batch();
    for (const n of [0n, 1n, 2n]) await revertOnce(b1, from, n);
    expect(await revertOnce(b2, from, 3n)).toBe(0);
  });

  it("after the wait, every further revert of the batch waits 24 hours again: at most one fee a day", async () => {
    const from = evm();
    const b = await batch();
    for (const n of [0n, 1n]) expect(await revertOnce(b, from, n)).toBe(0);
    expect(await revertOnce(b, from, 2n)).toBe(24 * 60);
    // The 24 hours have passed: the three reverts are older than a day. Events are append-only,
    // so the test backdates them as the owner, in one session whose triggers are off
    // (session_replication_role), so nothing else sees the change.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query("update receipt_anchor_events set recorded_at = recorded_at - interval '25 hours' where batch_id = $1 and state = 'failed'", [b]); // prettier-ignore
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
    expect(await revertOnce(b, from, 3n)).toBe(24 * 60);
  });
});

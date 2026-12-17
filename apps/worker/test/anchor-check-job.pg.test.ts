// REAL POSTGRES: the worker's anchor check job (ADR-023 §5.3 items 3, 4 and 8; §6.1; PR 4d-iv)
// against fake readers. Reconciliation by reading only (rule 5): every outcome is recorded from
// what both sources showed (rule 6), `unknown` once, and anything unsettled is read again later.
// Batches and claimed jobs are written as the tables' owner; attempts and states through the
// worker's own functions. The anchor tables hold no tenant data.
import { randomBytes, randomUUID } from "node:crypto";
import {
  type AnchorJob,
  type AnchorOpenAttempt,
  recordAnchorAttempt,
  recordAnchorState,
} from "@levyrail/db";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  ANCHOR_CHECK_CHAIN_OFF_RETRY_MS,
  type AnchorChainReader,
  type AnchorRead,
  checkBackoffMs,
  runAnchorCheck,
} from "../src/anchor-check-job.js";
import type { AnchorRecordFields } from "../src/anchor-send-job.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");
const READS = { block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore
const BASE_READS = { block: 12, block_hash: `0x${"ab".repeat(32)}`, ...READS };
const SOLANA_READS = { block: 300_000_123, ...READS };
const EXPIRED = { finalized_block_height: 1001, signature_found: false, sources: ["s1", "s2"] };

/** A fake reader: an answer per tx id (`not_found` otherwise); it keeps what it was asked. */
class FakeReader implements AnchorChainReader {
  readonly family: "evm" | "solana";
  readonly answers = new Map<string, AnchorRead>();
  readonly asked: { txId: string; record: AnchorRecordFields }[] = [];
  constructor(readonly chain: string) {
    this.family = chain.startsWith("eip155:") ? "evm" : "solana";
  }
  read(attempt: AnchorOpenAttempt, record: AnchorRecordFields): Promise<AnchorRead> {
    this.asked.push({ txId: attempt.txId, record });
    return Promise.resolve(this.answers.get(attempt.txId) ?? { outcome: "not_found" });
  }
}

describe("checkBackoffMs", () => {
  it("from 1 minute, doubling with each hand-out, at most 1 hour", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 50].map((c) => checkBackoffMs(c) / 60_000)).toEqual([
      1, 1, 2, 4, 8, 16, 32, 60, 60, 60,
    ]);
  });
});

describePg("anchor check job (ADR-023 §5.3, real Postgres)", () => {
  let pgx: FreshPostgres;
  let day = 0;
  const lines: string[] = [];
  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const batch = async () => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const root = randomBytes(32);
    const period = new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10);
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 64, $3, j.id from j returning id`,
      [period, cut, root],
    );
    return { b: r.rows[0]?.id ?? "", root, period };
  };
  const claimed = async (
    b: string,
    chain: string,
    kind: "anchor_send" | "anchor_check",
    claims = 1,
  ): Promise<AnchorJob> => {
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and chain = $2 and status <> 'done'", [b, chain]); // prettier-ignore
    const token = randomUUID();
    const leaseUntil = new Date(Date.now() + 600_000);
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $1, $2, $3, 'claimed', now(), $4, $5, $6) returning id`,
      [kind, b, chain, leaseUntil, token, claims],
    );
    return { jobId: r.rows[0]?.id ?? "", kind, batchId: b, chain, claims, claimToken: token, leaseUntil }; // prettier-ignore
  };
  const asClaim = (j: AnchorJob) => ({ jobId: j.jobId, claimToken: j.claimToken });
  /** A sent attempt on (batch, chain) and its check job claimed. */
  const sent = async (
    chain: string,
    from = chain === BASE ? `0x${hex(20)}` : b58(44),
    nonce: bigint | null = chain === BASE ? 0n : null,
  ) => {
    const { b, root, period } = await batch();
    const send = await claimed(b, chain, "anchor_send");
    const txId = chain === BASE ? `0x${hex(32)}` : b58(88);
    const id = await recordAnchorAttempt(pgx.worker, asClaim(send), { fromAddress: from, rawTx: randomBytes(100), txId, nonce, finalizedNonce: nonce, recentBlockhash: chain === BASE ? null : b58(44), lastValidBlockHeight: chain === BASE ? null : 1000n }); // prettier-ignore
    await recordAnchorState(pgx.worker, asClaim(send), {
      state: "sent",
      attemptId: id,
      sent: true,
    });
    return { b, root, period, id, txId, from, check: await claimed(b, chain, "anchor_check") };
  };
  const run = (r: FakeReader | null, job: AnchorJob, now = () => new Date()) =>
    runAnchorCheck(pgx.worker, { readers: new Map(r === null ? [] : [[r.chain, r]]), log: (l) => lines.push(l) }, job, now); // prettier-ignore
  const events = async (b: string) =>
    (
      await q<{
        state: string;
        reason: string | null;
        attempt_id: string | null;
        evidence: Record<string, unknown> | null;
      }>(
        "select state, reason, attempt_id, evidence from receipt_anchor_events where batch_id = $1 order by seq",
        [b],
      )
    ).rows;
  const jobs = async (b: string) =>
    (
      await q<{ kind: string; status: string; mins: number }>(
        "select kind, status, round(extract(epoch from run_after - clock_timestamp()) / 60)::int as mins from receipt_anchor_jobs where batch_id = $1 and status <> 'done' order by kind",
        [b],
      )
    ).rows.map((r) => [r.kind, r.status, r.mins]);
  const fee = async (id: string) =>
    (await q<{ fee: string | null }>("select fee_paid::text as fee from receipt_anchor_attempts where id = $1", [id])).rows[0]?.fee; // prettier-ignore
  const backdate = async (id: string, by: string) => {
    const cl = await pgx.adminPool.connect();
    try {
      await cl.query("set session_replication_role = replica");
      await cl.query(`update receipt_anchor_attempts set recorded_at = recorded_at - interval '${by}' where id = $1`, [id]); // prettier-ignore
    } finally {
      await cl.query("set session_replication_role = origin");
      cl.release();
    }
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    lines.length = 0;
  });

  it("Base, included: anchored with both reads, the attempt's own tx id and the fee; the record is the batch's", async () => {
    const s = await sent(BASE);
    const r = new FakeReader(BASE);
    r.answers.set(s.txId, {
      outcome: "included",
      failed: false,
      evidence: BASE_READS,
      feePaid: 2n ** 60n,
    });
    expect(await run(r, s.check)).toBe("anchored");
    expect(r.asked).toEqual([{ txId: s.txId, record: { period: s.period, treeSize: 64, root: new Uint8Array(s.root) } }]); // prettier-ignore
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.attempt_id, e?.evidence]).toEqual(["anchored", s.id, { ...BASE_READS, tx_id: s.txId }]); // prettier-ignore
    expect(await fee(s.id)).toBe((2n ** 60n).toString());
    expect(await jobs(s.b)).toEqual([]);
    expect(lines).toEqual([`anchor_anchored chain=${BASE}`]);
  });

  it("Base, reverted: failed with the reads, status 0 and the fee; a new send is queued now", async () => {
    const s = await sent(BASE);
    const r = new FakeReader(BASE);
    r.answers.set(s.txId, {
      outcome: "included",
      failed: true,
      evidence: BASE_READS,
      feePaid: 21_000n,
    });
    expect(await run(r, s.check)).toBe("reverted");
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.reason, e?.evidence]).toEqual(["failed", null, { ...BASE_READS, tx_id: s.txId, receipt_status: 0 }]); // prettier-ignore
    expect(await fee(s.id)).toBe("21000");
    expect(await jobs(s.b)).toEqual([["anchor_send", "queued", 0]]);
    expect(lines).toEqual([`anchor_reverted chain=${BASE}`]);
  });

  it("Solana, included with an error: failed with the reads, meta_err and the fee; an alert, and a new send in 24 hours (#1578)", async () => {
    const s = await sent(SOLANA);
    const r = new FakeReader(SOLANA);
    r.answers.set(s.txId, {
      outcome: "included",
      failed: true,
      evidence: SOLANA_READS,
      feePaid: 5000n,
    });
    expect(await run(r, s.check)).toBe("solana_failed");
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.reason, e?.evidence]).toEqual(["failed", null, { ...SOLANA_READS, tx_id: s.txId, meta_err: true }]); // prettier-ignore
    expect(await fee(s.id)).toBe("5000");
    expect(await jobs(s.b)).toEqual([["anchor_send", "queued", 1440]]);
    expect(lines).toEqual([`anchor_alert reason=anchor_solana_failed chain=${SOLANA}`]);
  });

  it("Solana, included without an error: anchored with the reads and the fee, no error key, nothing queued", async () => {
    const s = await sent(SOLANA);
    const r = new FakeReader(SOLANA);
    r.answers.set(s.txId, {
      outcome: "included",
      failed: false,
      evidence: SOLANA_READS,
      feePaid: 5000n,
    });
    expect(await run(r, s.check)).toBe("anchored");
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.reason, e?.evidence]).toEqual(["anchored", null, { ...SOLANA_READS, tx_id: s.txId }]); // prettier-ignore
    expect(await fee(s.id)).toBe("5000");
    expect(await jobs(s.b)).toEqual([]);
    expect(lines).toEqual([`anchor_anchored chain=${SOLANA}`]);
  });

  it("Solana, expired: the stored reads, and a new send queued now", async () => {
    const s = await sent(SOLANA);
    const r = new FakeReader(SOLANA);
    r.answers.set(s.txId, { outcome: "expired", evidence: EXPIRED });
    expect(await run(r, s.check)).toBe("expired");
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.attempt_id, e?.evidence]).toEqual(["expired", s.id, EXPIRED]);
    expect(await jobs(s.b)).toEqual([["anchor_send", "queued", 0]]);
    expect(lines).toEqual([`anchor_expired chain=${SOLANA}`]);
  });

  it("Base, the nonce used by something else: a key alert and nonce_consumed on the attempt's address; no send", async () => {
    const s = await sent(BASE);
    const r = new FakeReader(BASE);
    r.answers.set(s.txId, { outcome: "nonce_used" });
    expect(await run(r, s.check)).toBe("nonce_consumed");
    const e = (await q<{ state: string; reason: string; from_address: string }>("select state, reason, from_address from receipt_anchor_events where batch_id = $1 order by seq desc limit 1", [s.b])).rows[0]; // prettier-ignore
    expect(e).toEqual({ state: "failed", reason: "nonce_consumed", from_address: s.from });
    expect(await jobs(s.b)).toEqual([]);
    expect(lines).toEqual([`anchor_alert reason=anchor_nonce_consumed chain=${BASE}`]);
  });

  it("not settled: no event, read again from 1 minute, doubling, at most an hour", async () => {
    const s = await sent(BASE);
    const r = new FakeReader(BASE);
    expect(await run(r, s.check)).toBe("reading");
    expect(await jobs(s.b)).toEqual([["anchor_check", "queued", 1]]);
    expect(await run(r, await claimed(s.b, BASE, "anchor_check", 4))).toBe("reading");
    expect(await jobs(s.b)).toEqual([["anchor_check", "queued", 8]]);
    const sol = await sent(SOLANA);
    expect(await run(new FakeReader(SOLANA), await claimed(sol.b, SOLANA, "anchor_check", 20))).toBe("reading"); // prettier-ignore
    expect(await jobs(sol.b)).toEqual([["anchor_check", "queued", 60]]);
    expect((await events(s.b)).map((e) => e.state)).toEqual(["sent"]);
  });

  it("Base, 24 hours on: unknown once (not_found or sources_disagree), then read every hour; a landing is still anchored", async () => {
    const s = await sent(BASE);
    const r = new FakeReader(BASE);
    await backdate(s.id, "24 hours 30 seconds");
    expect(await run(r, s.check)).toBe("reading");
    await backdate(s.id, "1 minute");
    expect(await run(r, await claimed(s.b, BASE, "anchor_check", 9))).toBe("unknown");
    expect((await events(s.b)).map((e) => [e.state, e.reason])).toEqual([["sent", null], ["unknown", "not_found"]]); // prettier-ignore
    expect(await jobs(s.b)).toEqual([["anchor_check", "queued", 60]]);
    expect(await run(r, await claimed(s.b, BASE, "anchor_check", 10))).toBe("reading");
    expect(await events(s.b)).toHaveLength(2);
    expect(await jobs(s.b)).toEqual([["anchor_check", "queued", 60]]);
    r.answers.set(s.txId, {
      outcome: "included",
      failed: false,
      evidence: BASE_READS,
      feePaid: 30_000n,
    });
    expect(await run(r, await claimed(s.b, BASE, "anchor_check", 11))).toBe("anchored");
    const t = await sent(BASE);
    await backdate(t.id, "25 hours");
    r.answers.set(t.txId, { outcome: "sources_disagree" });
    expect(await run(r, t.check)).toBe("unknown");
    expect((await events(t.b)).at(-1)?.reason).toBe("sources_disagree");
  });

  it("after a person's replacement both attempts are read; the included one is anchored", async () => {
    const s = await sent(BASE);
    const replacementTx = `0x${hex(32)}`;
    const replacement = (await q<{ id: string }>("select record_anchor_manual($1, $2, 'replace', 'an operator', $3, null, $4, $5) as id", [s.b, BASE, s.id, randomBytes(90), replacementTx])).rows[0]?.id; // prettier-ignore
    const r = new FakeReader(BASE);
    r.answers.set(replacementTx, { outcome: "included", failed: false, evidence: BASE_READS, feePaid: 40_000n }); // prettier-ignore
    expect(await run(r, await claimed(s.b, BASE, "anchor_check"))).toBe("anchored");
    expect(r.asked.map((a) => a.txId)).toEqual([s.txId, replacementTx]);
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.attempt_id, e?.evidence?.tx_id]).toEqual(["anchored", replacement, replacementTx]); // prettier-ignore
  });

  it("Base: one attempt's nonce used while another is not found yet is still read; `expired` is Solana's only", async () => {
    const s = await sent(BASE);
    const replacementTx = `0x${hex(32)}`;
    await q("select record_anchor_manual($1, $2, 'replace', 'an operator', $3, null, $4, $5)", [s.b, BASE, s.id, randomBytes(90), replacementTx]); // prettier-ignore
    const r = new FakeReader(BASE);
    r.answers.set(s.txId, { outcome: "nonce_used" });
    expect(await run(r, await claimed(s.b, BASE, "anchor_check"))).toBe("reading");
    r.answers.set(s.txId, { outcome: "expired", evidence: EXPIRED });
    r.answers.set(replacementTx, { outcome: "expired", evidence: EXPIRED });
    expect(await run(r, await claimed(s.b, BASE, "anchor_check"))).toBe("reading");
    expect((await events(s.b)).map((e) => e.state)).toEqual(["sent"]);
    expect(lines).toEqual([]);
  });

  /** A person's replacement of `attempt` on its nonce; `sent` also records its replacement_sent. */
  const replace = async (b: string, attempt: string, sentToo: boolean) => {
    const tx = `0x${hex(32)}`;
    const id = (await q<{ id: string }>("select record_anchor_manual($1, $2, 'replace', 'an operator', $3, null, $4, $5) as id", [b, BASE, attempt, randomBytes(90), tx])).rows[0]?.id ?? ""; // prettier-ignore
    if (sentToo) await q("select record_anchor_manual($1, $2, 'replacement_sent', 'an operator', $3, null, null, null)", [b, BASE, id]); // prettier-ignore
    return { id, tx };
  };

  it("Base, nonce_consumed needs every open attempt: the replacement's nonce_used alone settles nothing", async () => {
    const s = await sent(BASE);
    const rep = await replace(s.b, s.id, true);
    const r = new FakeReader(BASE);
    r.answers.set(rep.tx, { outcome: "nonce_used" });
    expect(await run(r, await claimed(s.b, BASE, "anchor_check"))).toBe("reading");
    r.answers.set(s.txId, { outcome: "sources_disagree" });
    expect(await run(r, await claimed(s.b, BASE, "anchor_check"))).toBe("reading");
    expect((await events(s.b)).map((e) => e.state)).toEqual(["sent", "sent"]);
    expect(lines).toEqual([]);
    r.answers.set(s.txId, { outcome: "nonce_used" });
    expect(await run(r, await claimed(s.b, BASE, "anchor_check"))).toBe("nonce_consumed");
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.reason, e?.attempt_id]).toEqual(["failed", "nonce_consumed", rep.id]);
    expect(lines).toEqual([`anchor_alert reason=anchor_nonce_consumed chain=${BASE}`]);
  });

  it("Base, unknown is per sending of the latest attempt: not before a replacement is sent, once after, sources_disagree first", async () => {
    const s = await sent(BASE);
    const r = new FakeReader(BASE);
    await backdate(s.id, "25 hours");
    expect(await run(r, s.check)).toBe("unknown");
    const rep = await replace(s.b, s.id, false);
    await backdate(rep.id, "25 hours");
    // the replacement is recorded but not sent yet: no unknown for it, read again within the hour
    expect(await run(r, await claimed(s.b, BASE, "anchor_check", 9))).toBe("reading");
    expect((await events(s.b)).map((e) => e.state)).toEqual(["sent", "unknown"]);
    await q("select record_anchor_manual($1, $2, 'replacement_sent', 'an operator', $3, null, null, null)", [s.b, BASE, rep.id]); // prettier-ignore
    r.answers.set(rep.tx, { outcome: "not_found" });
    r.answers.set(s.txId, { outcome: "sources_disagree" });
    lines.length = 0;
    expect(await run(r, await claimed(s.b, BASE, "anchor_check", 10))).toBe("unknown");
    const e = (await events(s.b)).at(-1);
    expect([e?.state, e?.reason, e?.attempt_id]).toEqual(["unknown", "sources_disagree", rep.id]);
    expect(lines).toEqual([`anchor_alert reason=anchor_unknown chain=${BASE}`]);
    expect(await run(r, await claimed(s.b, BASE, "anchor_check", 11))).toBe("reading");
    expect((await events(s.b)).filter((x) => x.state === "unknown")).toHaveLength(2);
    expect(await jobs(s.b)).toEqual([["anchor_check", "queued", 60]]);
  });

  it("no reader for the chain: an alert, again in 6 hours; nothing open or anchored: the job ends", async () => {
    const s = await sent(SOLANA);
    expect(await run(null, s.check)).toBe("chain_off");
    expect(await jobs(s.b)).toEqual([["anchor_check", "queued", ANCHOR_CHECK_CHAIN_OFF_RETRY_MS / 60_000]]); // prettier-ignore
    const r = new FakeReader(SOLANA);
    r.answers.set(s.txId, {
      outcome: "included",
      failed: false,
      evidence: SOLANA_READS,
      feePaid: 5000n,
    });
    await run(r, await claimed(s.b, SOLANA, "anchor_check"));
    const again = await claimed(s.b, SOLANA, "anchor_check");
    expect(await run(r, again)).toBe("anchored_already");
    const { b } = await batch();
    const empty = await claimed(b, BASE, "anchor_check");
    expect(await run(new FakeReader(BASE), empty)).toBe("nothing_open");
    expect(await jobs(b)).toEqual([]);
  });

  it("a job of another kind is refused before any read", async () => {
    const { b } = await batch();
    const r = new FakeReader(BASE);
    await expect(run(r, await claimed(b, BASE, "anchor_send"))).rejects.toThrow(
      "not an anchor_check job",
    );
    expect(r.asked).toEqual([]);
  });
});

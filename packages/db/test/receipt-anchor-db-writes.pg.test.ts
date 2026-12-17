// REAL POSTGRES: the typed wrappers of the worker's anchor writes (ADR-023 PR 4d-ii, §5.3, §6.1):
// anchorNextNonce, recordAnchorAttempt and recordAnchorState over 0125 and 0128. The functions'
// own rules are tested in receipt-anchor-attempt-fns and receipt-anchor-state-fns; these cases
// check the mapping: every parameter in its place, bigints exact past 2^53, bytes as sent, and
// each refusal as AnchorRefused or AnchorDbError with its code. The anchor tables hold no tenant
// data; the API role is refused in org A's and B's context.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AnchorClaim,
  AnchorDbError,
  AnchorRefused,
  anchorNextNonce,
  recordAnchorAttempt,
  recordAnchorState,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");
const evm = () => `0x${hex(20)}`;
const BIG = 2n ** 62n + 7n;

const failure = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("the call succeeded");
};

describePg("anchor write wrappers (0125, 0128, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs = {} as Record<"A" | "B", string>;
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
  const claimed = async (b: string, chain: string, kind = "anchor_send"): Promise<AnchorClaim> => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $1, $2, $3, 'claimed', now(), now() + interval '10 minutes', $4, 1)
       returning id`,
      [kind, b, chain, token],
    );
    return { jobId: r.rows[0]?.id ?? "", claimToken: token };
  };
  const done = (b: string, kind: string) =>
    q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = $2", [b, kind]); // prettier-ignore
  const baseAttempt = (from: string, nonce: bigint, finalized = nonce) => ({
    fromAddress: from,
    rawTx: randomBytes(120),
    txId: `0x${hex(32)}`,
    nonce,
    finalizedNonce: finalized,
    recentBlockhash: null,
    lastValidBlockHeight: null,
  });
  const sentAt = async (id: string) =>
    (await q<{ sent: boolean }>("select sent_at is not null as sent from receipt_anchor_attempts where id = $1", [id])).rows[0]?.sent; // prettier-ignore
  const txOf = async (id: string) =>
    (await q<{ tx_id: string }>("select tx_id from receipt_anchor_attempts where id = $1", [id])).rows[0]?.tx_id ?? ""; // prettier-ignore
  const READS_BASE = { block: 12, block_hash: `0x${"ab".repeat(32)}`, block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore
  /** A batch with one attempt from `from`, sent, and its check job claimed. */
  const checking = async (chain: string, from: string, nonce: bigint | null) => {
    const b = await batch();
    const send = await claimed(b, chain);
    const id = await recordAnchorAttempt(pgx.worker, send, {
      fromAddress: from,
      rawTx: randomBytes(120),
      txId: chain === SOLANA ? b58(88) : `0x${hex(32)}`,
      nonce,
      finalizedNonce: nonce,
      recentBlockhash: chain === SOLANA ? b58(44) : null,
      lastValidBlockHeight: chain === SOLANA ? 1000n : null,
    });
    await recordAnchorState(pgx.worker, send, { state: "sent", attemptId: id, sent: true });
    await done(b, "anchor_check");
    return { b, id, from, check: await claimed(b, chain, "anchor_check") };
  };
  const events = async (b: string) =>
    (
      await q<{ state: string; reason: string | null; from_address: string | null }>(
        "select state, reason, from_address from receipt_anchor_events where batch_id = $1 order by seq",
        [b],
      )
    ).rows.map((e) => [e.state, e.reason, e.from_address]);

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) orgs[k] = await createOrg(pgx.admin, k);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the API role cannot call them, in org A's, B's or no context", async () => {
    const claim = { jobId: randomUUID(), claimToken: randomUUID() };
    for (const ctx of [null, orgs.A, orgs.B]) {
      const run = (f: (db: typeof pgx.app) => Promise<unknown>) =>
        ctx === null ? f(pgx.app) : withOrg(pgx.app, ctx, (tx) => f(tx));
      await expectDbError(run((db) => anchorNextNonce(db, claim, evm(), 0n)), /anchor_next_nonce failed/); // prettier-ignore
      const err = await failure(run((db) => recordAnchorState(db, claim, { state: "pending", reason: "fee_cap" }))); // prettier-ignore
      expect(err).toBeInstanceOf(AnchorDbError);
      expect((err as AnchorDbError).code).toBe("42501");
    }
  });

  it("anchorNextNonce: the finalized nonce when none is recorded, then the next one, exact past 2^53", async () => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const from = evm();
    expect(await anchorNextNonce(pgx.worker, send, from, BIG)).toBe(BIG);
    await recordAnchorAttempt(pgx.worker, send, baseAttempt(from, BIG));
    expect(await anchorNextNonce(pgx.worker, send, from, 0n)).toBe(BIG + 1n);
    const sol = await claimed(await batch(), SOLANA);
    const err = await failure(anchorNextNonce(pgx.worker, sol, from, 0n));
    expect(err).toBeInstanceOf(AnchorDbError);
    expect((err as AnchorDbError).code).toBe("23514");
  });

  it("recordAnchorAttempt: every field in its place, the bytes as given; Solana's blockhash and height", async () => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const a = baseAttempt(evm(), BIG);
    const id = await recordAnchorAttempt(pgx.worker, send, a);
    const row = (
      await q<{
        from_address: string;
        raw_tx: Buffer;
        tx_id: string;
        nonce: string;
        made_by: string;
      }>(
        "select from_address, raw_tx, tx_id, nonce::text as nonce, made_by from receipt_anchor_attempts where id = $1",
        [id],
      )
    ).rows[0];
    expect([row?.from_address, row?.tx_id, row?.nonce, row?.made_by]).toEqual([a.fromAddress, a.txId, BIG.toString(), "worker"]); // prettier-ignore
    expect(Buffer.from(row?.raw_tx ?? []).equals(Buffer.from(a.rawTx))).toBe(true);
    const sol = await claimed(await batch(), SOLANA);
    const blockhash = b58(44);
    const sid = await recordAnchorAttempt(pgx.worker, sol, {
      fromAddress: b58(44),
      rawTx: randomBytes(200),
      txId: b58(88),
      nonce: null,
      finalizedNonce: null,
      recentBlockhash: blockhash,
      lastValidBlockHeight: BIG,
    });
    const srow = (
      await q<{ recent_blockhash: string; h: string; nonce: string | null }>(
        "select recent_blockhash, last_valid_block_height::text as h, nonce from receipt_anchor_attempts where id = $1",
        [sid],
      )
    ).rows[0];
    expect(srow).toEqual({ recent_blockhash: blockhash, h: BIG.toString(), nonce: null });
  });

  it("recordAnchorAttempt: the LRA refusals are AnchorRefused, and store nothing", async () => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const from = evm();
    const stale = await failure(recordAnchorAttempt(pgx.worker, send, baseAttempt(from, 5n, 4n)));
    expect(stale).toBeInstanceOf(AnchorRefused);
    expect((stale as AnchorRefused).refusal).toBe("anchor_nonce_stale");
    const ahead = await failure(recordAnchorAttempt(pgx.worker, send, baseAttempt(from, 4n, 5n)));
    // LRA05 is checked before LRA04: a stale read never raises a key alert (0125)
    expect((ahead as AnchorRefused).refusal).toBe("anchor_nonce_stale");
    await recordAnchorAttempt(pgx.worker, send, baseAttempt(from, 4n));
    const live = await failure(recordAnchorAttempt(pgx.worker, send, baseAttempt(from, 5n)));
    expect((live as AnchorRefused).refusal).toBe("anchor_attempt_live");
    const other = await claimed(await batch(), BASE);
    const busy = await failure(recordAnchorAttempt(pgx.worker, other, baseAttempt(from, 5n)));
    expect((busy as AnchorRefused).refusal).toBe("anchor_address_busy");
    expect(
      (await q<{ n: string }>("select count(*)::text as n from receipt_anchor_attempts where batch_id = $1", [b])).rows[0]?.n, // prettier-ignore
    ).toBe("1");
  });

  it("recordAnchorState: the send job's sent, pending and nonce_consumed, each in its place", async () => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const from = evm();
    expect(await recordAnchorState(pgx.worker, send, { state: "pending", reason: "insufficient_funds" })).toBe(1); // prettier-ignore
    const b2 = await batch();
    const s2 = await claimed(b2, BASE);
    expect(await recordAnchorState(pgx.worker, s2, { state: "failed", reason: "nonce_consumed", fromAddress: from })).toBe(1); // prettier-ignore
    expect(await events(b2)).toEqual([["failed", "nonce_consumed", from]]);
    const b3 = await batch();
    const s3 = await claimed(b3, BASE);
    const id = await recordAnchorAttempt(pgx.worker, s3, baseAttempt(evm(), 0n));
    expect(await recordAnchorState(pgx.worker, s3, { state: "sent", attemptId: id, sent: false })).toBe(1); // prettier-ignore
    const row = (await q<{ sent: boolean }>("select sent_at is not null as sent from receipt_anchor_attempts where id = $1", [id])).rows[0]; // prettier-ignore
    expect(row?.sent).toBe(false);
    expect(await events(b)).toEqual([["pending", "insufficient_funds", null]]);
    const b4 = await batch();
    expect(await recordAnchorState(pgx.worker, await claimed(b4, BASE), { state: "pending", reason: "fee_cap" })).toBe(1); // prettier-ignore
    expect(await events(b4)).toEqual([["pending", "fee_cap", null]]);
  });

  it("recordAnchorAttempt: the nonce and the nonce read at finalized are not swapped (LRA04 with a finalized read ahead)", async () => {
    // next is 1 after an anchored nonce 0; a finalized read of 2 is ahead of it (LRA04). Swapped,
    // the nonce 2 would be stale (LRA05).
    const fresh = evm();
    const f = await checking(BASE, fresh, 0n);
    const tx = await txOf(f.id);
    await recordAnchorState(pgx.worker, f.check, { state: "anchored", attemptId: f.id, evidence: { ...READS_BASE, tx_id: tx }, feePaid: 21_000n }); // prettier-ignore
    const next = await claimed(await batch(), BASE);
    const keyAhead = await failure(
      recordAnchorAttempt(pgx.worker, next, baseAttempt(fresh, 1n, 2n)),
    );
    expect((keyAhead as AnchorRefused).refusal).toBe("anchor_key_nonce_ahead");
    expect(await recordAnchorAttempt(pgx.worker, next, baseAttempt(fresh, 1n, 0n))).toEqual(
      expect.any(String),
    );
  });

  it("recordAnchorState: the check job's expired, reverted failed, nonce_consumed and unknown, each in its place", async () => {
    const sol = await checking(SOLANA, b58(44), null);
    const expired = { finalized_block_height: 1001, signature_found: false, sources: ["s1", "s2"] };
    expect(await recordAnchorState(pgx.worker, sol.check, { state: "expired", attemptId: sol.id, evidence: expired })).toBe(2); // prettier-ignore
    const ev = (await q<{ state: string; attempt_id: string; evidence: unknown }>("select state, attempt_id, evidence from receipt_anchor_events where batch_id = $1 and state = 'expired'", [sol.b])).rows[0]; // prettier-ignore
    expect([ev?.attempt_id, ev?.evidence]).toEqual([sol.id, expired]);
    const rev = await checking(BASE, evm(), 0n);
    const revEvidence = { ...READS_BASE, receipt_status: 0, tx_id: await txOf(rev.id) };
    await recordAnchorState(pgx.worker, rev.check, { state: "failed", reason: null, attemptId: rev.id, evidence: revEvidence, feePaid: BIG }); // prettier-ignore
    const rrow = (await q<{ fee: string; reason: string | null; attempt_id: string }>("select a.fee_paid::text as fee, e.reason, e.attempt_id from receipt_anchor_attempts a join receipt_anchor_events e on e.attempt_id = a.id and e.state = 'failed' where a.id = $1", [rev.id])).rows[0]; // prettier-ignore
    expect(rrow).toEqual({ fee: BIG.toString(), reason: null, attempt_id: rev.id });
    const nc = await checking(BASE, evm(), 0n);
    await recordAnchorState(pgx.worker, nc.check, { state: "failed", reason: "nonce_consumed", attemptId: nc.id }); // prettier-ignore
    const nrow = (await q<{ reason: string; attempt_id: string; from_address: string }>("select reason, attempt_id, from_address from receipt_anchor_events where batch_id = $1 and state = 'failed'", [nc.b])).rows[0]; // prettier-ignore
    expect(nrow).toEqual({ reason: "nonce_consumed", attempt_id: nc.id, from_address: nc.from });
    const un = await checking(BASE, evm(), 0n);
    const cl = await pgx.adminPool.connect();
    try {
      await cl.query("set session_replication_role = replica");
      await cl.query("update receipt_anchor_attempts set recorded_at = recorded_at - interval '25 hours' where id = $1", [un.id]); // prettier-ignore
    } finally {
      await cl.query("set session_replication_role = origin");
      cl.release();
    }
    await recordAnchorState(pgx.worker, un.check, { state: "unknown", reason: "sources_disagree", attemptId: un.id }); // prettier-ignore
    const urow = (await q<{ reason: string; attempt_id: string }>("select reason, attempt_id from receipt_anchor_events where batch_id = $1 and state = 'unknown'", [un.b])).rows[0]; // prettier-ignore
    expect(urow).toEqual({ reason: "sources_disagree", attempt_id: un.id });
  });

  it("recordAnchorState: anchored with its evidence and a fee past 2^53; a refused state is 23514 and writes nothing", async () => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const id = await recordAnchorAttempt(pgx.worker, send, baseAttempt(evm(), 0n));
    await recordAnchorState(pgx.worker, send, { state: "sent", attemptId: id, sent: true });
    expect(await sentAt(id)).toBe(true);
    await done(b, "anchor_check");
    const check = await claimed(b, BASE, "anchor_check");
    const tooSoon = await failure(recordAnchorState(pgx.worker, check, { state: "unknown", reason: "not_found", attemptId: id })); // prettier-ignore
    expect((tooSoon as AnchorDbError).code).toBe("23514");
    const tx = (await q<{ tx_id: string }>("select tx_id from receipt_anchor_attempts where id = $1", [id])).rows[0]?.tx_id ?? ""; // prettier-ignore
    const evidence = { block: 12, block_hash: `0x${"ab".repeat(32)}`, block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"], tx_id: tx }; // prettier-ignore
    const unsafe = await failure(recordAnchorState(pgx.worker, check, { state: "anchored", attemptId: id, evidence: { ...evidence, block: 2 ** 53 }, feePaid: BIG })); // prettier-ignore
    expect(unsafe).toBeInstanceOf(TypeError);
    expect(await recordAnchorState(pgx.worker, check, { state: "anchored", attemptId: id, evidence, feePaid: BIG })).toBe(2); // prettier-ignore
    const row = (await q<{ fee: string; evidence: unknown }>("select a.fee_paid::text as fee, e.evidence from receipt_anchor_attempts a join receipt_anchor_events e on e.attempt_id = a.id and e.state = 'anchored' where a.id = $1", [id])).rows[0]; // prettier-ignore
    expect(row?.fee).toBe(BIG.toString());
    expect(row?.evidence).toEqual(evidence);
  });

  it("a claim that is gone is AnchorDbError 55P03 for each wrapper", async () => {
    const b = await batch();
    const gone = { jobId: (await claimed(b, BASE)).jobId, claimToken: randomUUID() };
    // thunks: each call starts only when its failure is awaited (no unhandled rejection)
    for (const p of [
      () => anchorNextNonce(pgx.worker, gone, evm(), 0n),
      () => recordAnchorAttempt(pgx.worker, gone, baseAttempt(evm(), 0n)),
      () => recordAnchorState(pgx.worker, gone, { state: "pending", reason: "fee_cap" }),
    ]) {
      const err = await failure(p());
      expect(err).toBeInstanceOf(AnchorDbError);
      expect((err as AnchorDbError).code).toBe("55P03");
    }
  });
});

// REAL POSTGRES: migration 0128 (ADR-023 PR 3b-ii(b), §5.3, §6, §6.1): record_anchor_state, the
// worker's changes of an anchor's state. Only levyrail_worker calls it, with a live claim of an
// anchor_send or anchor_check job. The anchor tables are global and hold no tenant data; the
// tenant case checks that an org's context (A and B) gives the API role nothing. Batches and
// claimed jobs are written here as the tables' owner; attempts through record_anchor_attempt.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");
const evm = () => `0x${hex(20)}`;
const FN = "record_anchor_state(uuid, uuid, text, text, uuid, text, boolean, jsonb, bigint)";
const ROLES = ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker"];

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

describePg("record_anchor_state (0128, real Postgres)", () => {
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
  const events = async (b: string) =>
    (
      await q<{
        seq: number;
        chain: string;
        state: string;
        reason: string | null;
        from_address: string | null;
      }>(
        "select seq, chain, state, reason, from_address from receipt_anchor_events where batch_id = $1 order by seq",
        [b],
      )
    ).rows.map((e) => [e.seq, e.chain, e.state, e.reason, e.from_address]);
  const attemptRow = async (id: string) =>
    (
      await q<{ sent: boolean; fee: string | null }>(
        "select sent_at is not null as sent, fee_paid::text as fee from receipt_anchor_attempts where id = $1",
        [id],
      )
    ).rows[0];
  /** A Base batch with one recorded attempt, its send job still claimed. */
  const baseSent = async (from = evm()) => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const id = await attempt(send, BASE, { from, nonce: 0n, finalized: 0n });
    return { b, send, id, from };
  };
  /** As baseSent, then sent, with the check job claimed. */
  const baseChecking = async (from = evm()) => {
    const s = await baseSent(from);
    await record(s.send, { state: "sent", attempt: s.id, sent: true });
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = 'anchor_check'", [s.b]); // prettier-ignore
    return { ...s, check: await claimed(s.b, BASE, "anchor_check") };
  };
  const solanaChecking = async () => {
    const b = await batch();
    const send = await claimed(b, SOLANA);
    const id = await attempt(send, SOLANA, { from: b58(44) });
    await record(send, { state: "sent", attempt: id, sent: true });
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = 'anchor_check'", [b]); // prettier-ignore
    return { b, id, check: await claimed(b, SOLANA, "anchor_check") };
  };
  const READS = { block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore
  const ANCHORED = { block: 12, block_hash: `0x${"ab".repeat(32)}`, ...READS };
  const ANCHORED_SOLANA = { block: 300_000_123, ...READS };
  const REVERTED = { ...ANCHORED, receipt_status: 0 };
  const EXPIRED = { finalized_block_height: 1001, signature_found: false, sources: ["s1", "s2"] };

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) orgs[k] = await createOrg(pgx.admin, k);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("grants: only levyrail_worker executes it; the API role cannot, in org A's, B's or no context", async () => {
    const rows = (
      await q<{ role: string; ok: boolean }>(
        `select r as role, has_function_privilege(r, $1, 'EXECUTE') as ok from unnest($2::text[]) r`,
        [FN, ROLES],
      )
    ).rows;
    expect(rows.map((r) => [r.role, r.ok])).toEqual(ROLES.map((r) => [r, r === "levyrail_worker"]));
    const query = sql`select record_anchor_state(gen_random_uuid(), gen_random_uuid(), 'sent', null, null, null, true, null, null)`; // prettier-ignore
    for (const ctx of [null, orgs.A, orgs.B])
      await expectDbError(
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query)),
        /permission denied for function record_anchor_state/,
      );
  });

  it("sent: the event, sent_at only when it went out, the send done and one check queued in a minute", async () => {
    const s = await baseSent();
    expect(await record(s.send, { state: "sent", attempt: s.id, sent: true })).toBe(1);
    expect(await attemptRow(s.id)).toEqual({ sent: true, fee: null });
    expect(await jobs(s.b, BASE)).toEqual([["anchor_send", "done", null], ["anchor_check", "queued", 1]]); // prettier-ignore
    expect(await events(s.b)).toEqual([[1, BASE, "sent", null, null]]);
    // Restarted: the outcome of the send is unknown, so sent_at stays null and nothing is resent.
    const r = await baseSent();
    await record(r.send, { state: "sent", attempt: r.id, sent: false });
    expect(await attemptRow(r.id)).toEqual({ sent: false, fee: null });
    expect(await jobs(r.b, BASE)).toEqual([["anchor_send", "done", null], ["anchor_check", "queued", 1]]); // prettier-ignore
    // Only the latest attempt, and only before any event about it.
    const again = await claimed(s.b, BASE);
    expect(await sqlstate(record(again, { state: "sent", attempt: s.id, sent: true }))).toBe(
      "23514",
    );
    // Not an older attempt either: here a person's replacement on the same nonce came after it.
    const old = await baseSent();
    await q(
      `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
       values (gen_random_uuid(), $1, $2, 2, $3, $4, $5, 0, 'an operator')`,
      [old.b, BASE, old.from, randomBytes(100), `0x${hex(32)}`],
    );
    await expectDbError(
      record(old.send, { state: "sent", attempt: old.id, sent: true }),
      /sent is about the latest attempt/,
    );
  });

  it("the claim is checked first: a reclaimed job records nothing and waits on no lock", async () => {
    const s = await baseSent();
    const stale = { job: s.send.job, token: randomUUID() };
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended('receipt_anchor_batch:' || $1, 0))", [s.b]); // prettier-ignore
      await holder.query(
        "select pg_advisory_xact_lock(hashtextextended('receipt_anchor_address:' || $1 || ':' || $2, 0))",
        [BASE, s.from],
      );
      await expectDbError(
        record(stale, { state: "sent", attempt: s.id, sent: true }),
        /claim|anchor job/,
      );
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await events(s.b)).toEqual([]);
    expect(await attemptRow(s.id)).toEqual({ sent: false, fee: null });
  });

  it("send: pending waits 6 hours; nonce_consumed names its address, waits 1 hour and blocks new attempts", async () => {
    for (const reason of ["insufficient_funds", "fee_cap"]) {
      const b = await batch();
      const j = await claimed(b, BASE);
      await record(j, { state: "pending", reason });
      expect(await jobs(b, BASE)).toEqual([["anchor_send", "queued", 360]]);
      expect(await events(b)).toEqual([[1, BASE, "pending", reason, null]]);
    }
    const b = await batch();
    const j = await claimed(b, BASE);
    const from = evm();
    expect(await sqlstate(record(j, { state: "failed", reason: "nonce_consumed" }))).toBe("23514");
    await record(j, { state: "failed", reason: "nonce_consumed", from });
    expect(await events(b)).toEqual([[1, BASE, "failed", "nonce_consumed", from]]);
    expect(await jobs(b, BASE)).toEqual([["anchor_send", "queued", 60]]);
    const next = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(next, BASE, { from, nonce: 5n, finalized: 5n }))).toBe("LRA03");
  });

  it("anchored: evidence and an integer fee written once; nothing follows on that (batch, chain)", async () => {
    const c = await baseChecking();
    const fee = 2n ** 62n + 7n;
    expect(await sqlstate(record(c.check, { state: "anchored", attempt: c.id, fee }))).toBe(
      "23514",
    );
    expect(await sqlstate(record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: -1n }))).toBe("23514"); // prettier-ignore
    // No included transaction is free: 0 would be an unknown fee written as known (rule 7).
    expect(await sqlstate(record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: 0n }))).toBe("23514"); // prettier-ignore
    expect(await record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee })).toBe(2); // prettier-ignore
    expect(await attemptRow(c.id)).toEqual({ sent: true, fee: fee.toString() });
    expect((await jobs(c.b, BASE)).at(-1)).toEqual(["anchor_check", "done", null]);
    for (const [kind, s] of [
      ["anchor_check", { state: "anchored", attempt: c.id, evidence: ANCHORED, fee }],
      ["anchor_check", { state: "unknown", attempt: c.id }],
      ["anchor_send", { state: "pending", reason: "fee_cap" }],
    ] as const) {
      await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and status = 'claimed'", [c.b]); // prettier-ignore
      expect(await sqlstate(record(await claimed(c.b, BASE, kind), s))).toBe("23514");
    }
    // The other chain of the batch is not anchored: its attempt is recorded.
    const other = await claimed(c.b, SOLANA);
    expect(await attempt(other, SOLANA, { from: b58(44) })).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("expired (Solana) needs a finalized height above the attempt's last valid one and no signature; then a new send", async () => {
    const c = await solanaChecking();
    for (const evidence of [
      { ...EXPIRED, finalized_block_height: 1000 },
      { ...EXPIRED, finalized_block_height: "1001" },
      { ...EXPIRED, finalized_block_height: 1001.5 },
      { ...EXPIRED, signature_found: true },
      { finalized_block_height: 1001 },
    ])
      expect([evidence, await sqlstate(record(c.check, { state: "expired", attempt: c.id, evidence }))]).toEqual([evidence, "23514"]); // prettier-ignore
    expect(await sqlstate(record(c.check, { state: "expired", attempt: c.id, evidence: EXPIRED, fee: 5000n }))).toBe("23514"); // prettier-ignore
    await record(c.check, { state: "expired", attempt: c.id, evidence: EXPIRED });
    expect((await jobs(c.b, SOLANA)).slice(-2)).toEqual([["anchor_check", "done", null], ["anchor_send", "queued", 0]]); // prettier-ignore
    expect(await attemptRow(c.id)).toEqual({ sent: true, fee: null });
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = 'anchor_send'", [c.b]); // prettier-ignore
    expect(await attempt(await claimed(c.b, SOLANA), SOLANA, { from: b58(44) })).toMatch(/^[0-9a-f-]{36}$/); // prettier-ignore
    // Base has no expiry.
    const base = await baseChecking();
    expect(await sqlstate(record(base.check, { state: "expired", attempt: base.id, evidence: EXPIRED }))).toBe("23514"); // prettier-ignore
  });

  it("failed, reverted (Base): status 0 and the fee; a new attempt follows and can land", async () => {
    const c = await baseChecking();
    expect(await sqlstate(record(c.check, { state: "failed", attempt: c.id, evidence: { ...REVERTED, receipt_status: 1 }, fee: 21000n }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(record(c.check, { state: "failed", attempt: c.id, fee: 21000n }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(record(c.check, { state: "failed", attempt: c.id, evidence: REVERTED }))).toBe("23514"); // prettier-ignore
    await record(c.check, { state: "failed", attempt: c.id, evidence: REVERTED, fee: 21000n });
    expect(await attemptRow(c.id)).toEqual({ sent: true, fee: "21000" });
    expect((await jobs(c.b, BASE)).slice(-2)).toEqual([["anchor_check", "done", null], ["anchor_send", "queued", 0]]); // prettier-ignore
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = 'anchor_send'", [c.b]); // prettier-ignore
    const send = await claimed(c.b, BASE);
    const second = await attempt(send, BASE, { from: c.from, nonce: 1n, finalized: 1n });
    await record(send, { state: "sent", attempt: second, sent: true });
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = 'anchor_check'", [c.b]); // prettier-ignore
    const check = await claimed(c.b, BASE, "anchor_check");
    expect(await sqlstate(record(check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: 1n }))).toBe("23514"); // prettier-ignore
    await record(check, { state: "anchored", attempt: second, evidence: ANCHORED, fee: 30000n });
    expect((await events(c.b)).map((e) => e[2])).toEqual(["sent", "failed", "sent", "anchored"]);
  });

  it("failed (Solana, included with an error; #1578): the reads, meta_err true and the fee; the attempt is final and a new send follows in 24 hours", async () => {
    const c = await solanaChecking();
    const FAILED_SOLANA = { ...ANCHORED_SOLANA, meta_err: true };
    for (const evidence of [
      { ...FAILED_SOLANA, meta_err: false },
      { ...FAILED_SOLANA, meta_err: "true" },
      { ...FAILED_SOLANA, meta_err: null },
      ANCHORED_SOLANA,
      { ...FAILED_SOLANA, receipt_status: 0 },
      { ...FAILED_SOLANA, block_hash: `0x${"ab".repeat(32)}` },
      { ...FAILED_SOLANA, sources: ["s1", "s1"] },
      { meta_err: true },
    ])
      expect([evidence, await sqlstate(record(c.check, { state: "failed", attempt: c.id, evidence, fee: 5000n }))]).toEqual([evidence, "23514"]); // prettier-ignore
    expect(await sqlstate(record(c.check, { state: "failed", attempt: c.id, evidence: FAILED_SOLANA }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(record(c.check, { state: "failed", attempt: c.id, evidence: { ...FAILED_SOLANA, tx_id: b58(88) }, fee: 5000n }))).toBe("23514"); // prettier-ignore
    expect((await events(c.b)).map((e) => e[2])).toEqual(["sent"]);
    await record(c.check, { state: "failed", attempt: c.id, evidence: FAILED_SOLANA, fee: 5000n });
    expect((await events(c.b)).at(-1)).toEqual([2, SOLANA, "failed", null, null]);
    expect(await attemptRow(c.id)).toEqual({ sent: true, fee: "5000" });
    expect((await jobs(c.b, SOLANA)).slice(-2)).toEqual([["anchor_check", "done", null], ["anchor_send", "queued", 1440]]); // prettier-ignore
    // the attempt is final: nothing more is recorded about it, and a new attempt is accepted
    const again = await claimed(c.b, SOLANA, "anchor_check");
    expect(await sqlstate(record(again, { state: "anchored", attempt: c.id, evidence: ANCHORED_SOLANA, fee: 5000n }))).toBe("23514"); // prettier-ignore
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1", [c.b]); // prettier-ignore
    expect(await attempt(await claimed(c.b, SOLANA), SOLANA, { from: b58(44) })).toMatch(/^[0-9a-f-]{36}$/); // prettier-ignore
    // Base still names its own key: meta_err is not a Base status
    const base = await baseChecking();
    expect(await sqlstate(record(base.check, { state: "failed", attempt: base.id, evidence: { ...ANCHORED, meta_err: true }, fee: 21000n }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(record(base.check, { state: "failed", attempt: base.id, evidence: { ...REVERTED, meta_err: true }, fee: 21000n }))).toBe("23514"); // prettier-ignore
    // anchored names no error, on either chain
    expect(await sqlstate(record(base.check, { state: "anchored", attempt: base.id, evidence: REVERTED, fee: 21000n }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(record(base.check, { state: "anchored", attempt: base.id, evidence: { ...ANCHORED, meta_err: false }, fee: 21000n }))).toBe("23514"); // prettier-ignore
    const sol = await solanaChecking();
    expect(await sqlstate(record(sol.check, { state: "anchored", attempt: sol.id, evidence: FAILED_SOLANA, fee: 5000n }))).toBe("23514"); // prettier-ignore
    await record(sol.check, {
      state: "anchored",
      attempt: sol.id,
      evidence: ANCHORED_SOLANA,
      fee: 5000n,
    });
    await record(base.check, {
      state: "anchored",
      attempt: base.id,
      evidence: ANCHORED,
      fee: 21000n,
    });
  });

  it("failed, reverted, needs the same two reads as anchored; else nothing is written and no send is queued", async () => {
    const c = await baseChecking();
    const without = (k: string) => Object.fromEntries(Object.entries(REVERTED).filter(([x]) => x !== k)); // prettier-ignore
    const before = { events: await events(c.b), jobs: await jobs(c.b, BASE) };
    for (const evidence of [
      { ...REVERTED, sources: ["s1"] },
      { ...REVERTED, sources: ["s1", "s1"] },
      without("block"),
      without("block_hash"),
      without("block_time"),
      without("read_at"),
      { ...REVERTED, block_hash: "0xAB" },
    ])
      expect(await sqlstate(record(c.check, { state: "failed", attempt: c.id, evidence, fee: 21000n }))).toBe("23514"); // prettier-ignore
    expect({ events: await events(c.b), jobs: await jobs(c.b, BASE) }).toEqual(before);
    expect((await attemptRow(c.id))?.fee).toBeNull();
  });

  it("the reads name the attempt's own transaction: another tx_id, or none, is refused", async () => {
    const c = await baseChecking();
    // A person's replacement on the same nonce: two transactions, one outcome each.
    const replacement = (
      await q<{ id: string; tx_id: string }>(
        `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
           values (gen_random_uuid(), $1, $2, 2, $3, $4, $5, 0, 'an operator') returning id, tx_id`,
        [c.b, BASE, c.from, randomBytes(100), `0x${hex(32)}`],
      )
    ).rows[0] ?? { id: "", tx_id: "" };
    const before = await events(c.b);
    for (const [state, base] of [
      ["anchored", ANCHORED],
      ["failed", REVERTED],
    ] as const) {
      for (const tx_id of [replacement.tx_id, undefined, 7, `0x${"cd".repeat(32)}`])
        expect(await sqlstate(record(c.check, { state, attempt: c.id, evidence: { ...base, tx_id }, fee: 1n }))).toBe("23514"); // prettier-ignore
    }
    expect(await events(c.b)).toEqual(before);
    expect((await attemptRow(c.id))?.fee).toBeNull();
    // Named by its own tx_id, the replacement's outcome is recorded.
    await record(c.check, { state: "anchored", attempt: replacement.id, evidence: { ...ANCHORED, tx_id: replacement.tx_id }, fee: 2n }); // prettier-ignore
    expect((await attemptRow(replacement.id))?.fee).toBe("2");
  });

  it("failed, nonce_consumed from a check: the attempt's address, no new send, and the alert holds", async () => {
    const c = await baseChecking();
    expect(await sqlstate(record(c.check, { state: "failed", reason: "nonce_consumed", attempt: c.id, from: evm() }))).toBe("23514"); // prettier-ignore
    await record(c.check, { state: "failed", reason: "nonce_consumed", attempt: c.id });
    expect((await events(c.b)).at(-1)).toEqual([2, BASE, "failed", "nonce_consumed", c.from]);
    expect((await jobs(c.b, BASE)).at(-1)).toEqual(["anchor_check", "done", null]);
    expect(await sqlstate(attempt(await claimed(await batch(), BASE), BASE, { from: c.from, nonce: 1n, finalized: 1n }))).toBe("LRA03"); // prettier-ignore
  });

  it("unknown (Base): only 24 hours after the attempt was recorded; the check goes on an hour later", async () => {
    const c = await baseChecking();
    expect(await sqlstate(record(c.check, { state: "unknown", attempt: c.id }))).toBe("23514");
    // 24 hours earlier, written past the append-only guard as the owner (triggers off).
    const cl = await pgx.adminPool.connect();
    try {
      await cl.query("set session_replication_role = replica");
      const back = (by: string) =>
        cl.query(
          `update receipt_anchor_attempts set recorded_at = recorded_at - interval '${by}', sent_at = sent_at - interval '${by}' where id = $1`,
          [c.id],
        );
      await back("23 hours 59 minutes");
      expect(await sqlstate(record(c.check, { state: "unknown", attempt: c.id }))).toBe("23514");
      await back("1 minute");
    } finally {
      await cl.query("set session_replication_role = origin");
      cl.release();
    }
    for (const reason of [null, "not_found", "sources_disagree"]) {
      await record(c.check, { state: "unknown", reason, attempt: c.id });
      expect((await jobs(c.b, BASE)).at(-1)).toEqual(["anchor_check", "queued", 60]);
      await q("update receipt_anchor_jobs set status = 'claimed', lease_until = now() + interval '5 minutes', claim_token = $2 where id = $1", [c.check.job, c.check.token]); // prettier-ignore
    }
    // A landing later is still anchored.
    await record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: 1n });
    const s = await solanaChecking();
    expect(await sqlstate(record(s.check, { state: "unknown", attempt: s.id }))).toBe("23514");
  });

  it("the attempt: of the job's batch and chain, not final, the latest unless anchored", async () => {
    const c = await baseChecking();
    const elsewhere = await baseChecking();
    await expectDbError(
      record(c.check, { state: "anchored", attempt: elsewhere.id, evidence: ANCHORED, fee: 1n }),
      /the attempt is not one of the job's batch and chain/,
    );
    expect(await sqlstate(record(c.check, { state: "unknown", attempt: randomUUID() }))).toBe("23514"); // prettier-ignore
    // A person's replacement on the same nonce: two live attempts.
    const replacement =
      (
        await q<{ id: string }>(
          `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
           values (gen_random_uuid(), $1, $2, 2, $3, $4, $5, 0, 'an operator') returning id`,
          [c.b, BASE, c.from, randomBytes(100), `0x${hex(32)}`],
        )
      ).rows[0]?.id ?? "";
    await record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: 1n });
    // The original landed: the replacement is final too, has no fee, and no later state names it.
    const final = await q<{ ok: boolean }>("select anchor_attempt_final($1) as ok", [replacement]);
    expect(final.rows[0]?.ok).toBe(true);
    expect(await attemptRow(c.id)).toEqual({ sent: true, fee: "1" });
    expect((await attemptRow(replacement))?.fee).toBeNull();
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and status <> 'done'", [c.b]); // prettier-ignore
    for (const s of [
      { state: "unknown", attempt: replacement },
      { state: "anchored", attempt: replacement, evidence: ANCHORED, fee: 2n },
    ])
      expect(await sqlstate(record(await claimed(c.b, BASE, "anchor_check"), s))).toBe("23514");
    expect((await attemptRow(replacement))?.fee).toBeNull();
    // Final now: nothing more about it.
    const again = await claimed(elsewhere.b, BASE, "anchor_check");
    await q(
      "update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where id = $1",
      [elsewhere.check.job],
    );
    await record(again, { state: "failed", attempt: elsewhere.id, evidence: REVERTED, fee: 1n });
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and status <> 'done'", [elsewhere.b]); // prettier-ignore
    const third = await claimed(elsewhere.b, BASE, "anchor_check");
    expect(await sqlstate(record(third, { state: "unknown", attempt: elsewhere.id }))).toBe("23514"); // prettier-ignore
  });

  it("every other combination of job, state, reason and argument is refused and writes nothing", async () => {
    const c = await baseChecking();
    const send = await claimed(await batch(), BASE);
    const sol = await solanaChecking();
    const sent = await baseSent();
    const before = await events(c.b);
    const cases: [Job, St][] = [
      [send, { state: "anchored", evidence: ANCHORED, fee: 1n }],
      [send, { state: "sent" }],
      [send, { state: "pending" }],
      [send, { state: "pending", reason: "not_found" }],
      [send, { state: "pending", reason: "fee_cap", from: evm() }],
      [send, { state: "unknown" }],
      [send, { state: "built" }],
      [c.check, { state: "sent", attempt: c.id, sent: true }],
      [c.check, { state: "pending", reason: "fee_cap" }],
      [c.check, { state: "anchored" }],
      [c.check, { state: "unknown", attempt: c.id, sent: false }],
      [c.check, { state: "unknown", reason: "fee_cap", attempt: c.id }],
      [c.check, { state: "failed", reason: "key_alert_cleared", attempt: c.id }],
      [c.check, { state: "sent", reason: "manual_rebroadcast", attempt: c.id, sent: true }],
      [c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: 1n, from: c.from }],
      [sol.check, { state: "failed", attempt: sol.id, evidence: REVERTED, fee: 1n }],
      [sol.check, { state: "failed", reason: "nonce_consumed", attempt: sol.id }],
      [sent.send, { state: "sent", attempt: sent.id, sent: true, from: sent.from }],
    ];
    for (const [j, s] of cases) expect([s, await sqlstate(record(j, s))]).toEqual([s, "23514"]);
    expect(await events(c.b)).toEqual(before);
    expect((await events(sol.b)).length).toBe(1);
    expect(await events(sent.b)).toEqual([]);
  });

  it("seq counts per batch across its chains", async () => {
    const b = await batch();
    const base = await claimed(b, BASE);
    const sol = await claimed(b, SOLANA);
    expect(await record(base, { state: "pending", reason: "fee_cap" })).toBe(1);
    expect(await record(sol, { state: "pending", reason: "insufficient_funds" })).toBe(2);
    const by = await q<{ made_by: string }>("select distinct made_by from receipt_anchor_events where batch_id = $1", [b]); // prettier-ignore
    expect(by.rows).toEqual([{ made_by: "worker" }]);
  });

  /** Holds an advisory lock in another session while `run` starts; returns whether `run` waited. */
  const whileHeld = async (key: string, run: () => Promise<unknown>) => {
    const holder = await pgx.adminPool.connect();
    let done = false;
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      const p = run().finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      const waited = !done;
      await holder.query("commit");
      await p;
      return waited;
    } finally {
      await holder.query("rollback").catch(() => undefined);
      holder.release();
    }
  };

  it("locks: Base waits on the attempt's address and on the batch; Solana on the batch only", async () => {
    const c = await baseChecking();
    expect(await whileHeld(`receipt_anchor_address:${BASE}:${c.from}`, () => record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: 1n }))).toBe(true); // prettier-ignore
    const d = await baseChecking();
    expect(await whileHeld(`receipt_anchor_batch:${d.b}`, () => record(d.check, { state: "anchored", attempt: d.id, evidence: ANCHORED, fee: 1n }))).toBe(true); // prettier-ignore
    // A send job's nonce_consumed takes the address it names.
    const from = evm();
    const j = await claimed(await batch(), BASE);
    expect(await whileHeld(`receipt_anchor_address:${BASE}:${from}`, () => record(j, { state: "failed", reason: "nonce_consumed", from }))).toBe(true); // prettier-ignore
    const s = await solanaChecking();
    expect(await whileHeld(`receipt_anchor_batch:${s.b}`, () => record(s.check, { state: "anchored", attempt: s.id, evidence: ANCHORED_SOLANA, fee: 5000n }))).toBe(true); // prettier-ignore
    const t = await solanaChecking();
    expect(await whileHeld(`receipt_anchor_address:${SOLANA}:x`, () => record(t.check, { state: "anchored", attempt: t.id, evidence: ANCHORED_SOLANA, fee: 5000n }))).toBe(false); // prettier-ignore
  });

  it("anchored stores the two reads: block, block time, time read, two sources, and the block hash on Base only", async () => {
    const c = await baseChecking();
    const { block_hash: _h, ...noHash } = ANCHORED;
    for (const evidence of [
      {},
      noHash,
      { ...ANCHORED, block: "12" },
      { ...ANCHORED, block: -1 },
      { ...ANCHORED, block: 1.5 },
      { ...ANCHORED, block_hash: "0xAB" },
      { ...ANCHORED, block_time: "yesterday" },
      { ...ANCHORED, read_at: null },
      { ...ANCHORED, sources: ["s1"] },
      { ...ANCHORED, sources: ["s1", "s1"] },
      { ...ANCHORED, sources: ["s1", "s2", "s3"] },
      { ...ANCHORED, sources: ["https://rpc.example/key", "s2"] },
      { ...ANCHORED, sources: ["s1", 2] },
      { ...ANCHORED, sources: "s1,s2" },
    ])
      expect([evidence, await sqlstate(record(c.check, { state: "anchored", attempt: c.id, evidence, fee: 1n }))]).toEqual([evidence, "23514"]); // prettier-ignore
    expect(await events(c.b)).toHaveLength(1);
    await record(c.check, { state: "anchored", attempt: c.id, evidence: ANCHORED, fee: 1n });
    const s = await solanaChecking();
    expect(await sqlstate(record(s.check, { state: "anchored", attempt: s.id, evidence: ANCHORED, fee: 5000n }))).toBe("23514"); // prettier-ignore
    await record(s.check, { state: "anchored", attempt: s.id, evidence: ANCHORED_SOLANA, fee: 5000n }); // prettier-ignore
    expect(_h).toMatch(/^0x/);
  });

  it("failed, reverted: after a person's replacement, the original may be the one included; the replacement is then final and a new send follows", async () => {
    const c = await baseChecking();
    const replacement =
      (
        await q<{ id: string }>(
          `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
           values (gen_random_uuid(), $1, $2, 2, $3, $4, $5, 0, 'an operator') returning id`,
          [c.b, BASE, c.from, randomBytes(100), `0x${hex(32)}`],
        )
      ).rows[0]?.id ?? "";
    // nonce_consumed still names the latest live attempt only.
    expect(await sqlstate(record(c.check, { state: "failed", reason: "nonce_consumed", attempt: c.id }))).toBe("23514"); // prettier-ignore
    await record(c.check, { state: "failed", attempt: c.id, evidence: REVERTED, fee: 21000n });
    expect(await attemptRow(c.id)).toEqual({ sent: true, fee: "21000" });
    const final = await q<{ ok: boolean }>("select anchor_attempt_final($1) as ok", [replacement]);
    expect(final.rows[0]?.ok).toBe(true);
    expect((await jobs(c.b, BASE)).at(-1)).toEqual(["anchor_send", "queued", 0]);
  });

  it("a send job records pending or nonce_consumed only while its (batch, chain) has no live attempt", async () => {
    const s = await baseSent();
    expect(await sqlstate(record(s.send, { state: "pending", reason: "insufficient_funds" }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(record(s.send, { state: "failed", reason: "nonce_consumed", from: s.from }))).toBe("23514"); // prettier-ignore
    expect(await events(s.b)).toEqual([]);
    // Reclaimed after recording its attempt, it records sent (not knowing whether it went out).
    await record(s.send, { state: "sent", attempt: s.id, sent: false });
    expect((await jobs(s.b, BASE)).at(-1)).toEqual(["anchor_check", "queued", 1]);
  });

  it("the queue: a queued job of the other kind becomes the needed one; one of the same kind is kept", async () => {
    const queue = (b: string, chain: string, kind: string, mins: number) =>
      q(`insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
         values (gen_random_uuid(), $1, $2, $3, 'queued', now() + make_interval(mins => $4))`, [kind, b, chain, mins]); // prettier-ignore
    // sent while a send of the key is queued: the check is not dropped.
    const s = await baseSent();
    await queue(s.b, BASE, "anchor_send", 30);
    await record(s.send, { state: "sent", attempt: s.id, sent: true });
    expect(await jobs(s.b, BASE)).toEqual([["anchor_send", "done", null], ["anchor_check", "queued", 1]]); // prettier-ignore
    // expired while a check of the key is queued: the send is not dropped.
    const e = await solanaChecking();
    await q("update receipt_anchor_jobs set status = 'done' where batch_id = $1 and status = 'queued'", [e.b]); // prettier-ignore
    await queue(e.b, SOLANA, "anchor_check", 30);
    await record(e.check, { state: "expired", attempt: e.id, evidence: EXPIRED });
    expect((await jobs(e.b, SOLANA)).filter((r) => r[1] === "queued")).toEqual([["anchor_send", "queued", 0]]); // prettier-ignore
    // sent while a check of the key is queued: kept, no second one.
    const t = await baseSent();
    await queue(t.b, BASE, "anchor_check", 30);
    await record(t.send, { state: "sent", attempt: t.id, sent: true });
    expect((await jobs(t.b, BASE)).filter((r) => r[1] === "queued")).toEqual([["anchor_check", "queued", 30]]); // prettier-ignore
  });

  it("the events' table check: evidence with anchored, expired and a reasonless failed, and only those", async () => {
    const sol = await solanaChecking();
    const base = await baseChecking();
    const ins = (b: string, chain: string, state: string, reason: string | null, attempt: string | null, evidence: string | null) =>
      q(`insert into receipt_anchor_events (id, batch_id, chain, seq, state, reason, from_address, attempt_id, evidence, made_by)
         values (gen_random_uuid(), $1, $2, 100, $3, $4, $5, $6, $7::jsonb, 'worker')`,
        [b, chain, state, reason, reason === "nonce_consumed" ? base.from : null, attempt, evidence]); // prettier-ignore
    const evidenceCheck = /receipt_anchor_events_evidence/;
    await expectDbError(ins(sol.b, SOLANA, "expired", null, sol.id, null), evidenceCheck);
    await expectDbError(ins(base.b, BASE, "failed", null, base.id, null), evidenceCheck);
    await expectDbError(ins(base.b, BASE, "failed", "nonce_consumed", null, "{}"), evidenceCheck);
    await expectDbError(ins(base.b, BASE, "unknown", null, base.id, "{}"), evidenceCheck);
    // Each passes the check with evidence on the right side (rolled back).
    for (const [b, chain, state, reason, att, ev] of [
      [sol.b, SOLANA, "expired", null, sol.id, "{}"],
      [base.b, BASE, "failed", null, base.id, "{}"],
      [base.b, BASE, "failed", "nonce_consumed", null, null],
    ] as const) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query(
          `insert into receipt_anchor_events (id, batch_id, chain, seq, state, reason, from_address, attempt_id, evidence, made_by)
           values (gen_random_uuid(), $1, $2, 100, $3, $4, $5, $6, $7::jsonb, 'worker')`,
          [b, chain, state, reason, reason === "nonce_consumed" ? base.from : null, att, ev],
        );
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
  });
});

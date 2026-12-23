// REAL POSTGRES: the worker's anchor send job (ADR-023 §5.3 items 1, 2, 5, 6 and 7; §6.1; PR 4d-iii)
// against fake chains. Rule 5: the attempt is recorded before the bytes are sent, they are sent
// once, and a job handed out again after recording never sends. Batches and claimed jobs are
// written as the tables' owner; everything else goes through the worker's own functions. The
// anchor tables hold no tenant data (the API role's refusal is tested with each function).
import { randomBytes, randomUUID } from "node:crypto";
import { type AnchorJob, recordAnchorAttempt, recordAnchorState } from "@levyrail/db";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  type AnchorChainSender,
  type AnchorRecordFields,
  AnchorSignerError,
  type SignedAnchorAttempt,
  runAnchorSend,
  signerRetryMs,
} from "../src/anchor-send-job.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");
const READS = { block: 12, block_hash: `0x${"ab".repeat(32)}`, block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore

/** A fake chain: it answers from its fields and keeps what it was asked. */
class FakeSender implements AnchorChainSender {
  readonly family: "evm" | "solana";
  readonly address: string;
  minBalance = 10n;
  funds = 100n;
  feeOk = true;
  finalized = 0n;
  sendFails = false;
  /** The error send() throws: the node's own refusal is no different from no answer. */
  sendError: Error = new Error("no answer");
  /** An EVM chain that gives no finalized nonce (a sender bug). */
  noFinalized = false;
  readonly calls: string[] = [];
  readonly signed: { record: AnchorRecordFields; nonce: bigint | null }[] = [];
  readonly sent: SignedAnchorAttempt[] = [];
  /** Runs inside send(), before it answers: the test checks the attempt is already stored. */
  beforeSend: (s: SignedAnchorAttempt) => Promise<void> = () => Promise.resolve();
  constructor(readonly chain: string) {
    this.family = chain.startsWith("eip155:") ? "evm" : "solana";
    this.address = this.family === "evm" ? `0x${hex(20)}` : b58(44);
  }
  balance() {
    this.calls.push("balance");
    return Promise.resolve(this.funds);
  }
  feeWithinCap() {
    this.calls.push("fee");
    return Promise.resolve(this.feeOk);
  }
  finalizedNonce() {
    this.calls.push("nonce");
    return Promise.resolve(this.family === "evm" && !this.noFinalized ? this.finalized : null);
  }
  /** Runs inside sign(): a concurrent worker can move the address's next nonce. */
  beforeSign: () => Promise<void> = () => Promise.resolve();
  /** A signer that does not sign (ADR-023a §3). */
  signError: Error | null = null;
  async sign(record: AnchorRecordFields, nonce: bigint | null): Promise<SignedAnchorAttempt> {
    this.calls.push("sign");
    await this.beforeSign();
    this.signed.push({ record, nonce });
    if (this.signError !== null) throw this.signError;
    const evm = this.family === "evm";
    return {
      rawTx: randomBytes(120),
      txId: evm ? `0x${hex(32)}` : b58(88),
      recentBlockhash: evm ? null : b58(44),
      lastValidBlockHeight: evm ? null : 1000n,
    };
  }
  async send(s: SignedAnchorAttempt): Promise<void> {
    this.calls.push("send");
    await this.beforeSend(s);
    this.sent.push(s);
    if (this.sendFails) throw this.sendError;
  }
}

describePg("anchor send job (ADR-023 §5.3, real Postgres)", () => {
  let pgx: FreshPostgres;
  let day = 0;
  const lines: string[] = [];
  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const deps = (...senders: FakeSender[]) => ({
    senders: new Map(senders.map((s) => [s.chain, s] as const)),
    log: (l: string) => lines.push(l),
  });
  const batch = async () => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const root = randomBytes(32);
    const period = new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10);
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 32, $3, j.id from j returning id`,
      [period, cut, root],
    );
    return { b: r.rows[0]?.id ?? "", root, period };
  };
  /** A claimed job of `kind` on (batch, chain), as claim_anchor_jobs hands it out. */
  const claimed = async (
    b: string,
    chain: string,
    kind: "anchor_send" | "anchor_check" = "anchor_send",
  ): Promise<AnchorJob> => {
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and chain = $2 and status <> 'done'", [b, chain]); // prettier-ignore
    const token = randomUUID();
    const leaseUntil = new Date(Date.now() + 600_000);
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $1, $2, $3, 'claimed', now(), $4, $5, 1) returning id`,
      [kind, b, chain, leaseUntil, token],
    );
    return { jobId: r.rows[0]?.id ?? "", kind, batchId: b, chain, claims: 1, claimToken: token, leaseUntil }; // prettier-ignore
  };
  const run = (s: FakeSender | null, job: AnchorJob) =>
    runAnchorSend(pgx.worker, s === null ? deps() : deps(s), job, () => new Date());
  const events = async (b: string, chain: string) =>
    (
      await q<{ state: string; reason: string | null; from_address: string | null }>(
        "select state, reason, from_address from receipt_anchor_events where batch_id = $1 and chain = $2 order by seq",
        [b, chain],
      )
    ).rows.map((e) => [e.state, e.reason, e.from_address]);
  const attempts = async (b: string, chain: string) =>
    (
      await q<{
        nonce: string | null;
        sent: boolean;
        from_address: string;
        raw_tx: Buffer;
        tx_id: string;
      }>(
        "select nonce::text as nonce, sent_at is not null as sent, from_address, raw_tx, tx_id from receipt_anchor_attempts where batch_id = $1 and chain = $2 order by attempt",
        [b, chain],
      )
    ).rows;
  /** The job's status and whole minutes until its run_after. */
  const jobState = async (id: string) => {
    const r = (
      await q<{ status: string; mins: number }>(
        "select status, round(extract(epoch from run_after - clock_timestamp()) / 60)::int as mins from receipt_anchor_jobs where id = $1",
        [id],
      )
    ).rows[0];
    return [r?.status, r?.status === "queued" ? r.mins : null];
  };
  /** Anchors (batch, chain) for `from` on nonce `nonce`, through the worker's own functions. */
  const anchoredFrom = async (from: string, nonce: bigint) => {
    const { b } = await batch();
    const send = await claimed(b, BASE);
    const claim = { jobId: send.jobId, claimToken: send.claimToken };
    const txId = `0x${hex(32)}`;
    const id = await recordAnchorAttempt(pgx.worker, claim, { fromAddress: from, rawTx: randomBytes(100), txId, nonce, finalizedNonce: nonce, recentBlockhash: null, lastValidBlockHeight: null }); // prettier-ignore
    await recordAnchorState(pgx.worker, claim, { state: "sent", attemptId: id, sent: true });
    const check = await claimed(b, BASE, "anchor_check");
    await recordAnchorState(pgx.worker, { jobId: check.jobId, claimToken: check.claimToken }, { state: "anchored", attemptId: id, evidence: { ...READS, tx_id: txId }, feePaid: 21_000n }); // prettier-ignore
    return b;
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

  it("Base: the balance and the fee first, the nonce from the database, the attempt stored before the one send", async () => {
    const { b, root, period } = await batch();
    const s = new FakeSender(BASE);
    s.finalized = 2n ** 62n;
    let storedBeforeSend = false;
    s.beforeSend = async (signed) => {
      const rows = await attempts(b, BASE);
      storedBeforeSend = rows.length === 1 && rows[0]?.tx_id === signed.txId && !rows[0].sent;
    };
    const job = await claimed(b, BASE);
    expect(await run(s, job)).toBe("sent");
    expect(s.calls).toEqual(["balance", "fee", "nonce", "sign", "send"]);
    expect(storedBeforeSend).toBe(true);
    expect(s.signed).toEqual([{ record: { period, treeSize: 32, root: new Uint8Array(root) }, nonce: 2n ** 62n }]); // prettier-ignore
    const [a] = await attempts(b, BASE);
    expect([a?.nonce, a?.sent, a?.from_address]).toEqual([(2n ** 62n).toString(), true, s.address]);
    expect(Buffer.from(a?.raw_tx ?? []).equals(Buffer.from(s.sent[0]?.rawTx ?? []))).toBe(true);
    expect(await events(b, BASE)).toEqual([["sent", null, null]]);
    expect(await jobState(job.jobId)).toEqual(["done", null]);
    expect(lines).toEqual([`anchor_sent chain=${BASE}`]);
  });

  it("Solana: no nonce, the blockhash and its height recorded; a send without an answer is sent false, never sent again", async () => {
    const { b } = await batch();
    const s = new FakeSender(SOLANA);
    s.sendFails = true;
    const job = await claimed(b, SOLANA);
    expect(await run(s, job)).toBe("sent_unknown");
    expect(s.calls).toEqual(["balance", "fee", "sign", "send"]);
    expect(s.signed[0]?.nonce).toBeNull();
    const [a] = await attempts(b, SOLANA);
    expect([a?.nonce, a?.sent]).toEqual([null, false]);
    expect(await events(b, SOLANA)).toEqual([["sent", null, null]]);
    expect(lines).toEqual([`anchor_sent_unknown chain=${SOLANA}`]);
  });

  it("a node's refusal (a JSON-RPC error such as nonce too low) is not a known no-send: sent false, once", async () => {
    const { b } = await batch();
    const s = new FakeSender(BASE);
    s.sendFails = true;
    s.sendError = new Error("anchor rpc eth_sendRawTransaction: unusable (-32000 nonce too low)");
    const job = await claimed(b, BASE);
    expect(await run(s, job)).toBe("sent_unknown");
    expect(s.calls.filter((c) => c === "send")).toHaveLength(1);
    expect((await attempts(b, BASE)).map((a) => a.sent)).toEqual([false]);
    expect(await events(b, BASE)).toEqual([["sent", null, null]]);
    expect(await jobState(job.jobId)).toEqual(["done", null]);
  });

  it("a reclaimed job whose claim is gone is refused, and nothing is recorded or ended", async () => {
    const { b } = await batch();
    const first = await claimed(b, BASE);
    await recordAnchorAttempt(pgx.worker, { jobId: first.jobId, claimToken: first.claimToken }, { fromAddress: `0x${hex(20)}`, rawTx: randomBytes(100), txId: `0x${hex(32)}`, nonce: 0n, finalizedNonce: 0n, recentBlockhash: null, lastValidBlockHeight: null }); // prettier-ignore
    const second = await claimed(b, BASE);
    await q("update receipt_anchor_jobs set claim_token = gen_random_uuid() where id = $1", [second.jobId]); // prettier-ignore
    const s = new FakeSender(BASE);
    await expect(run(s, second)).rejects.toThrow();
    expect(s.calls).toEqual([]);
    expect(await events(b, BASE)).toEqual([]);
    expect((await jobState(second.jobId))[0]).toBe("claimed");
  });

  it("an EVM sender that gives no finalized nonce is a bug: nothing is signed or recorded", async () => {
    const { b } = await batch();
    const s = new FakeSender(BASE);
    s.noFinalized = true;
    await expect(run(s, await claimed(b, BASE))).rejects.toThrow("no finalized nonce");
    expect(s.calls).toEqual(["balance", "fee", "nonce"]);
    expect(await attempts(b, BASE)).toEqual([]);
  });

  it("a job handed out again after recording its attempt records sent false and never signs or sends", async () => {
    const { b } = await batch();
    const s = new FakeSender(BASE);
    const first = await claimed(b, BASE);
    // the first run recorded its attempt and stopped before the send (the worker died)
    await recordAnchorAttempt(pgx.worker, { jobId: first.jobId, claimToken: first.claimToken }, { fromAddress: s.address, rawTx: randomBytes(100), txId: `0x${hex(32)}`, nonce: 0n, finalizedNonce: 0n, recentBlockhash: null, lastValidBlockHeight: null }); // prettier-ignore
    expect(await events(b, BASE)).toEqual([]);
    const again = new FakeSender(BASE);
    const second = await claimed(b, BASE);
    expect(await run(again, second)).toBe("reclaimed");
    expect(again.calls).toEqual([]);
    expect((await attempts(b, BASE)).map((a) => a.sent)).toEqual([false]);
    expect(await events(b, BASE)).toEqual([["sent", null, null]]);
    // handed out a third time: the attempt has its event already; the job only ends
    const third = await claimed(b, BASE);
    expect(await run(new FakeSender(BASE), third)).toBe("reclaimed");
    expect(await jobState(third.jobId)).toEqual(["done", null]);
    expect(await events(b, BASE)).toEqual([["sent", null, null]]);
  });

  it("an anchored (batch, chain): the job ends and nothing is read from the chain", async () => {
    const from = `0x${hex(20)}`;
    const b = await anchoredFrom(from, 0n);
    const s = new FakeSender(BASE);
    const job = await claimed(b, BASE);
    expect(await run(s, job)).toBe("anchored_already");
    expect(s.calls).toEqual([]);
    expect(await jobState(job.jobId)).toEqual(["done", null]);
  });

  it("below the floor: insufficient_funds, an alert, no nonce and no blockhash used; again in 6 hours", async () => {
    const { b } = await batch();
    const s = new FakeSender(BASE);
    s.funds = 9n;
    const job = await claimed(b, BASE);
    expect(await run(s, job)).toBe("insufficient_funds");
    expect(s.calls).toEqual(["balance"]);
    expect(await events(b, BASE)).toEqual([["pending", "insufficient_funds", null]]);
    expect(await attempts(b, BASE)).toEqual([]);
    expect(lines).toEqual([`anchor_alert reason=anchor_wallet_low chain=${BASE}`]);
    const queued = (await q<{ mins: number }>("select round(extract(epoch from run_after - clock_timestamp()) / 60)::int as mins from receipt_anchor_jobs where batch_id = $1 and kind = 'anchor_send' and status = 'queued'", [b])).rows; // prettier-ignore
    expect(queued.map((r) => r.mins)).toEqual([360]);
  });

  it("at the floor it sends; above the fee cap: fee_cap, an alert, nothing signed", async () => {
    const { b } = await batch();
    const s = new FakeSender(SOLANA);
    s.funds = 10n;
    s.feeOk = false;
    const capped = await claimed(b, SOLANA);
    expect(await run(s, capped)).toBe("fee_cap");
    const again = (await q<{ mins: number }>("select round(extract(epoch from run_after - clock_timestamp()) / 60)::int as mins from receipt_anchor_jobs where batch_id = $1 and kind = 'anchor_send' and status = 'queued'", [b])).rows; // prettier-ignore
    expect(again.map((r) => r.mins)).toEqual([360]);
    expect(s.calls).toEqual(["balance", "fee"]);
    expect(await events(b, SOLANA)).toEqual([["pending", "fee_cap", null]]);
    expect(lines).toEqual([`anchor_alert reason=anchor_fee_cap chain=${SOLANA}`]);
    s.feeOk = true;
    expect(await run(s, await claimed(b, SOLANA))).toBe("sent");
  });

  it("a chain with no sender is off: an alert, nothing recorded, again in 6 hours", async () => {
    const { b } = await batch();
    const job = await claimed(b, SOLANA);
    expect(await run(null, job)).toBe("chain_off");
    expect(await events(b, SOLANA)).toEqual([]);
    const [, mins] = await jobState(job.jobId);
    expect(mins).toBe(360);
    expect(lines).toEqual([`anchor_alert reason=anchor_chain_off chain=${SOLANA}`]);
  });

  it("Base, the key used elsewhere: nonce_consumed with the address and a key alert, nothing sent; later sends wait an hour", async () => {
    const s = new FakeSender(BASE);
    await anchoredFrom(s.address, 0n);
    s.finalized = 3n; // the database's next is 1
    const { b } = await batch();
    expect(await run(s, await claimed(b, BASE))).toBe("nonce_consumed");
    expect(s.signed.map((x) => x.nonce)).toEqual([1n]);
    expect(s.sent).toEqual([]);
    expect(await events(b, BASE)).toEqual([["failed", "nonce_consumed", s.address]]);
    const deferred = (await q<{ mins: number }>("select round(extract(epoch from run_after - clock_timestamp()) / 60)::int as mins from receipt_anchor_jobs where batch_id = $1 and kind = 'anchor_send' and status = 'queued'", [b])).rows; // prettier-ignore
    expect(deferred.map((r) => r.mins)).toEqual([60]);
    expect(lines).toEqual([`anchor_alert reason=anchor_key_nonce_ahead chain=${BASE}`]);
    lines.length = 0;
    const next = await batch();
    const job = await claimed(next.b, BASE);
    expect(await run(s, job)).toBe("key_alert");
    expect(s.sent).toEqual([]);
    expect(await events(next.b, BASE)).toEqual([]);
    expect((await jobState(job.jobId))[1]).toBe(60);
    expect(lines).toEqual([`anchor_send_waiting reason=anchor_key_alert chain=${BASE}`]);
  });

  it("Base, an earlier attempt from the address not final: nothing sent, again in 5 minutes", async () => {
    const s = new FakeSender(BASE);
    const one = await batch();
    s.sendFails = true;
    expect(await run(s, await claimed(one.b, BASE))).toBe("sent_unknown");
    s.sendFails = false;
    const two = await batch();
    const job = await claimed(two.b, BASE);
    expect(await run(s, job)).toBe("address_busy");
    expect(s.sent).toHaveLength(1);
    expect(await attempts(two.b, BASE)).toEqual([]);
    expect((await jobState(job.jobId))[1]).toBe(5);
  });

  it("Base, the next nonce moved while signing (a concurrent worker): nonce_stale, nothing sent, again in 1 minute", async () => {
    const s = new FakeSender(BASE);
    const { b } = await batch();
    s.beforeSign = async () => {
      s.beforeSign = () => Promise.resolve();
      await anchoredFrom(s.address, 0n);
    };
    const job = await claimed(b, BASE);
    expect(await run(s, job)).toBe("nonce_stale");
    expect(s.signed.map((x) => x.nonce)).toEqual([0n]);
    expect(s.sent).toEqual([]);
    expect(await attempts(b, BASE)).toEqual([]);
    expect(await events(b, BASE)).toEqual([]);
    expect((await jobState(job.jobId))[1]).toBe(1);
    expect(lines).toEqual([`anchor_send_waiting reason=anchor_nonce_stale chain=${BASE}`]);
  });

  it("a signer that does not sign: an alert, nothing recorded, no event; asked again with the same nonce after a backoff (ADR-023a §3)", async () => {
    for (const code of ["signer_unavailable", "signer_refused", "signer_mismatch"] as const) {
      lines.length = 0;
      const s = new FakeSender(BASE);
      s.finalized = 4n;
      s.signError = new AnchorSignerError(code);
      const { b } = await batch();
      const job = await claimed(b, BASE);
      expect(await run(s, job)).toBe(code);
      expect(await attempts(b, BASE)).toEqual([]);
      expect(await events(b, BASE)).toEqual([]);
      expect(s.sent).toEqual([]);
      expect(await jobState(job.jobId)).toEqual(["queued", 1]);
      expect(lines).toEqual([`anchor_alert reason=anchor_${code} chain=${BASE}`]);
      // the next try signs the same fields with the same nonce, and sends once
      s.signError = null;
      expect(await run(s, await claimed(b, BASE))).toBe("sent");
      expect(s.signed.map((x) => x.nonce)).toEqual([4n, 4n]);
      expect(s.sent).toHaveLength(1);
      expect((await attempts(b, BASE)).map((a) => a.nonce)).toEqual(["4"]);
    }
    // the wait doubles per claim from 1 minute, at most 1 hour; any other error is not caught
    expect([1, 2, 3, 6, 7, 50].map(signerRetryMs)).toEqual([60_000, 120_000, 240_000, 1_920_000, 3_600_000, 3_600_000]); // prettier-ignore
    const s = new FakeSender(BASE);
    s.signError = new AnchorSignerError("signer_unavailable");
    const { b } = await batch();
    const job = await claimed(b, BASE);
    expect(await run(s, { ...job, claims: 3 })).toBe("signer_unavailable");
    expect(await jobState(job.jobId)).toEqual(["queued", 4]);
    const t = new FakeSender(BASE);
    t.signError = new Error("bug");
    const second = await batch();
    await expect(run(t, await claimed(second.b, BASE))).rejects.toThrow("bug");
  });

  it("a job of another kind is refused before any read", async () => {
    const { b } = await batch();
    const s = new FakeSender(BASE);
    const job = await claimed(b, BASE, "anchor_check");
    await expect(run(s, job)).rejects.toThrow("not an anchor_send job");
    expect(s.calls).toEqual([]);
  });
});

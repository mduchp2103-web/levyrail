// REAL POSTGRES: one anchor pass (ADR-023 §3, §5.3; 0123) with fake chains: the build is kept
// queued, due send and check jobs are claimed and run by kind, and a job that throws is said by
// kind and class only while the rest of the pass goes on.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import type { AnchorChainReader } from "../src/anchor-check-job.js";
import type { AnchorSetup } from "../src/anchor-config.js";
import { anchorPassDeps, runAnchorPass } from "../src/anchor-pass.js";
import type { AnchorChainSender } from "../src/anchor-send-job.js";

const BASE = "eip155:84532";
const SOLANA = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

const sender = (chain: string, failBalance = false): AnchorChainSender & { sent: number } => {
  const evm = chain.startsWith("eip155:");
  const s = {
    chain,
    family: evm ? ("evm" as const) : ("solana" as const),
    address: evm
      ? `0x${randomBytes(20).toString("hex")}`
      : "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
    minBalance: 1n,
    sent: 0,
    balance: () => (failBalance ? Promise.reject(new TypeError("boom https://x.test/key")) : Promise.resolve(10n)), // prettier-ignore
    feeWithinCap: () => Promise.resolve(true),
    finalizedNonce: () => Promise.resolve(evm ? 0n : null),
    sign: () =>
      Promise.resolve({
        rawTx: randomBytes(100),
        txId: evm ? `0x${randomBytes(32).toString("hex")}` : "5".repeat(88),
        recentBlockhash: evm ? null : "1".repeat(32),
        lastValidBlockHeight: evm ? null : 1000n,
      }),
    send: () => {
      s.sent++;
      return Promise.resolve();
    },
  };
  return s;
};
const reader = (chain: string): AnchorChainReader => ({
  chain,
  family: chain.startsWith("eip155:") ? "evm" : "solana",
  read: () => Promise.resolve({ outcome: "not_found" }),
});

describePg("anchor pass (ADR-023, real Postgres)", () => {
  let pgx: FreshPostgres;
  let day = 0;
  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** A batch with a due queued send job on `chain`. */
  const dueSend = async (chain: string) => {
    day += 1;
    const cut = new Date(Date.UTC(2024, 0, 1 + day));
    const period = new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10);
    const b = (await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
      [period, cut, randomBytes(32)],
    )).rows[0]?.id ?? ""; // prettier-ignore
    await q("update receipt_anchor_jobs set status = 'done' where batch_id = $1", [b]);
    await q("insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after) values (gen_random_uuid(), 'anchor_send', $1, $2, 'queued', now() - interval '1 second')", [b, chain]); // prettier-ignore
    return b;
  };
  const states = async (b: string) =>
    (await q<{ state: string }>("select state from receipt_anchor_events where batch_id = $1 order by seq", [b])).rows.map((r) => r.state); // prettier-ignore

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("anchoring off: no pass", () => {
    expect(anchorPassDeps({ chains: [], senders: new Map(), readers: new Map(), notes: [] }, () => undefined)).toBeNull(); // prettier-ignore
  });

  it("keeps one build queued, runs due sends by kind, and a throwing job is said by kind and class only", async () => {
    const lines: string[] = [];
    const base = sender(BASE);
    const broken = sender(SOLANA, true);
    const setup: AnchorSetup = {
      chains: [BASE, SOLANA],
      senders: new Map<string, AnchorChainSender>([
        [BASE, base],
        [SOLANA, broken],
      ]),
      readers: new Map([
        [BASE, reader(BASE)],
        [SOLANA, reader(SOLANA)],
      ]),
      notes: [],
    };
    const d = anchorPassDeps(setup, (l) => lines.push(l));
    if (d === null) throw new Error("no deps");
    const b1 = await dueSend(SOLANA);
    const b2 = await dueSend(BASE);
    // the first build is due at UTC midnight + 15 min (0123, ADR-023 §6.1): from then on it runs at
    // once (an empty day: no batch) and the next is queued for tomorrow; before then only the send
    // runs. Read on the database clock before and after the pass: across 00:15 either is right.
    const buildDue = async () =>
      (
        await q<{ due: boolean }>(
          "select clock_timestamp() >= (date_trunc('day', clock_timestamp() at time zone 'UTC') + interval '15 minutes') at time zone 'UTC' as due",
        )
      ).rows[0]?.due === true;
    const dueBefore = await buildDue();
    const ran = await runAnchorPass(pgx.worker, d);
    const dueAfter = await buildDue();
    expect(dueBefore === dueAfter ? [1 + (dueBefore ? 1 : 0)] : [1, 2]).toContain(ran);
    expect((await q("select 1 from receipt_anchor_jobs where kind = 'anchor_build' and status = 'queued' and run_after > now()")).rowCount).toBe(1); // prettier-ignore
    expect(await states(b2)).toEqual(["sent"]);
    expect(base.sent).toBe(1);
    expect(await states(b1)).toEqual([]);
    expect(lines).toEqual(["anchor_job_error kind=anchor_send error=TypeError", "anchor_sent chain=eip155:84532"]); // prettier-ignore
    // the throwing job keeps its claim until the lease ends: not handed out on the next pass
    lines.length = 0;
    expect(await runAnchorPass(pgx.worker, d)).toBe(0);
    expect(lines).toEqual([]);
    expect((await q("select 1 from receipt_anchor_jobs where kind = 'anchor_build' and status = 'queued'")).rowCount).toBe(1); // prettier-ignore
  });
  it("a job with less than its budget of lease left is not started", async () => {
    const base = sender(BASE);
    const setup: AnchorSetup = {
      chains: [BASE],
      senders: new Map<string, AnchorChainSender>([[BASE, base]]),
      readers: new Map([[BASE, reader(BASE)]]),
      notes: [],
    };
    // the worker clock 181 s ahead: a 300 s lease leaves under the 120 s budget
    const d = anchorPassDeps(
      setup,
      () => undefined,
      () => new Date(Date.now() + 181_000),
    );
    if (d === null) throw new Error("no deps");
    const b = await dueSend(BASE);
    expect(await runAnchorPass(pgx.worker, d)).toBe(0);
    expect(base.sent).toBe(0);
    expect(await states(b)).toEqual([]);
  });
  it("once stopped, the pass starts no further job: the rest stay claimed until their lease ends", async () => {
    const base = sender(BASE);
    const setup: AnchorSetup = {
      chains: [BASE],
      senders: new Map<string, AnchorChainSender>([[BASE, base]]),
      readers: new Map([[BASE, reader(BASE)]]),
      notes: [],
    };
    const d = anchorPassDeps(setup, () => undefined);
    if (d === null) throw new Error("no deps");
    const b = await dueSend(BASE);
    expect(await runAnchorPass(pgx.worker, d, () => true)).toBe(0);
    expect(base.sent).toBe(0);
    expect(await states(b)).toEqual([]);
    expect((await q("select status from receipt_anchor_jobs where batch_id = $1 and kind = 'anchor_send'", [b])).rows).toEqual([{ status: "claimed" }]); // prettier-ignore
  });
});

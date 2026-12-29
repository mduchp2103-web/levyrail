// REAL POSTGRES: a send job that is signing when the loop is told to stop records nothing
// (levyrail-ops #4 8052516194). With a remote signer (ADR-023a) the sign can take seconds; an
// attempt recorded during the stop wait could be cut between its record and its send, and on Base
// such an attempt needs a person (rule 5). A signature that is not recorded commits to nothing, so
// the job is left claimed and handed out again when its lease ends, and the next claim signs anew.
import { randomBytes, randomUUID } from "node:crypto";
import type { AnchorJob } from "@levyrail/db";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { CDP_SIGN_TIMEOUT_MS } from "../src/anchor-cdp.js";
import type { AnchorChainReader } from "../src/anchor-check-job.js";
import { anchorPassDeps, runAnchorPass } from "../src/anchor-pass.js";
import { CHAIN_RPC_TIMEOUT_MS } from "../src/chain-rpc.js";
import {
  type AnchorChainSender,
  type SignedAnchorAttempt,
  runAnchorSend,
} from "../src/anchor-send-job.js";
import { ANCHOR_STOP_WAIT_MS } from "../src/loop.js";

const BASE = "eip155:8453";
const hex = (n: number) => randomBytes(n).toString("hex");

/** A Base sender whose sign() runs `duringSign` first, as a slow remote signer would. */
class SlowSigner implements AnchorChainSender {
  readonly family = "evm" as const;
  readonly chain = BASE;
  readonly address = `0x${hex(20)}`;
  readonly minBalance = 10n;
  readonly calls: string[] = [];
  duringSign: () => void = () => undefined;
  balance() {
    return Promise.resolve(100n);
  }
  feeWithinCap() {
    return Promise.resolve(true);
  }
  finalizedNonce() {
    return Promise.resolve(7n);
  }
  sign(): Promise<SignedAnchorAttempt> {
    this.calls.push("sign");
    this.duringSign();
    return Promise.resolve({
      rawTx: randomBytes(120),
      txId: `0x${hex(32)}`,
      recentBlockhash: null,
      lastValidBlockHeight: null,
    });
  }
  send(): Promise<void> {
    this.calls.push("send");
    return Promise.resolve();
  }
}

describe("after the stop check, the work left fits inside the loop's stop wait", () => {
  it("the one send (one bounded RPC) leaves at least 5 s of the stop wait for the record and the state", () => {
    expect(ANCHOR_STOP_WAIT_MS - CHAIN_RPC_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
  });
  it("a CDP sign ends well inside the stop wait", () => {
    expect(ANCHOR_STOP_WAIT_MS - CDP_SIGN_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
  });
});

describePg("anchor send job when the loop stops during the sign (real Postgres)", () => {
  let pgx: FreshPostgres;
  let day = 0;
  const lines: string[] = [];
  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const batch = async () => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 5, 1 + day));
    const period = new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10);
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 32, $3, j.id from j returning id`,
      [period, cut, randomBytes(32)],
    );
    return r.rows[0]?.id ?? "";
  };
  /** A claimed send job on (batch, Base), as claim_anchor_jobs hands it out. */
  const claimed = async (b: string): Promise<AnchorJob> => {
    await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and status <> 'done'", [b]); // prettier-ignore
    const token = randomUUID();
    const leaseUntil = new Date(Date.now() + 600_000);
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), 'anchor_send', $1, $2, 'claimed', now(), $3, $4, 1) returning id`,
      [b, BASE, leaseUntil, token],
    );
    return { jobId: r.rows[0]?.id ?? "", kind: "anchor_send", batchId: b, chain: BASE, claims: 1, claimToken: token, leaseUntil }; // prettier-ignore
  };
  const counts = async (b: string, jobId: string) => {
    const r = await q<{ attempts: number; events: number; status: string }>(
      `select (select count(*)::int from receipt_anchor_attempts where batch_id = $1) as attempts,
              (select count(*)::int from receipt_anchor_events where batch_id = $1) as events,
              (select status from receipt_anchor_jobs where id = $2) as status`,
      [b, jobId],
    );
    return r.rows[0];
  };
  const deps = (s: SlowSigner) => ({
    senders: new Map([[BASE, s]]),
    log: (l: string) => lines.push(l),
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("stopped during the sign: no attempt, no event, no send; the job stays claimed", async () => {
    const b = await batch();
    const s = new SlowSigner();
    let stopping = false;
    s.duringSign = () => {
      stopping = true;
    };
    const job = await claimed(b);
    lines.length = 0;
    expect(await runAnchorSend(pgx.worker, deps(s), job, () => new Date(), () => stopping)).toBe("stopped"); // prettier-ignore
    expect(s.calls).toEqual(["sign"]);
    expect(await counts(b, job.jobId)).toEqual({ attempts: 0, events: 0, status: "claimed" });
    expect(lines).toEqual([`anchor_send_stopped chain=${BASE}`]);
  });

  it("the next claim of the same batch signs anew and sends once", async () => {
    const b = await batch();
    const first = new SlowSigner();
    let stopping = false;
    first.duringSign = () => {
      stopping = true;
    };
    await runAnchorSend(pgx.worker, deps(first), await claimed(b), () => new Date(), () => stopping); // prettier-ignore
    const again = new SlowSigner();
    const job = await claimed(b);
    expect(await runAnchorSend(pgx.worker, deps(again), job, () => new Date(), () => false)).toBe("sent"); // prettier-ignore
    expect(again.calls).toEqual(["sign", "send"]);
    expect(await counts(b, job.jobId)).toEqual({ attempts: 1, events: 1, status: "done" });
  });

  it("not stopped: the attempt is recorded and sent as before", async () => {
    const b = await batch();
    const s = new SlowSigner();
    const job = await claimed(b);
    expect(await runAnchorSend(pgx.worker, deps(s), job, () => new Date())).toBe("sent");
    expect(s.calls).toEqual(["sign", "send"]);
    expect(await counts(b, job.jobId)).toEqual({ attempts: 1, events: 1, status: "done" });
  });

  it("the anchor pass hands its stop to the send job: a stop during the sign records nothing", async () => {
    const b = await batch();
    await q("update receipt_anchor_jobs set status = 'done' where batch_id = $1", [b]);
    await q("insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after) values (gen_random_uuid(), 'anchor_send', $1, $2, 'queued', now() - interval '1 second')", [b, BASE]); // prettier-ignore
    const s = new SlowSigner();
    let stopping = false;
    s.duringSign = () => {
      stopping = true;
    };
    const reader: AnchorChainReader = { chain: BASE, family: "evm", read: () => Promise.resolve({ outcome: "not_found" }) }; // prettier-ignore
    const d = anchorPassDeps({ chains: [BASE], senders: new Map([[BASE, s]]), readers: new Map([[BASE, reader]]), notes: [] }, () => undefined); // prettier-ignore
    if (d === null) throw new Error("no deps");
    await runAnchorPass(pgx.worker, d, () => stopping);
    expect(s.calls).toEqual(["sign"]);
    const r = await q<{ attempts: number; status: string }>(
      `select (select count(*)::int from receipt_anchor_attempts where batch_id = $1) as attempts,
              (select status from receipt_anchor_jobs where batch_id = $1 and kind = 'anchor_send') as status`,
      [b],
    );
    expect(r.rows[0]).toEqual({ attempts: 0, status: "claimed" });
  });
});

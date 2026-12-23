// The cdp signer end to end (ADR-023a §4): the real Base sender and send job, a fake CDP and a
// fake chain, real Postgres. Two batches on two days go out once each, on consecutive nonces; CDP
// down, refusing, or a stop between CDP's answer and the record leave nothing recorded and the
// next try signs the same nonce; a batch is never sent twice; no credential reaches a log line or
// a row.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { BoundedRead } from "@levyrail/bounded-http";
import {
  type BaseAnchorFields,
  type ChainCall,
  type ChainReadAnswer,
  type ChainSource,
  baseAnchorAddress,
  baseTransactionHash,
  loadChainSources,
  signBaseAnchor,
  unsignedBaseAnchor,
} from "@levyrail/connectors-verified/chain";
import { type AnchorJob, recordAnchorState } from "@levyrail/db";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type BaseAnchorSigner, baseAnchorSender } from "../src/anchor-base.js";
import { type CdpPost, cdpBaseSigner, cdpKeysOf } from "../src/anchor-cdp.js";
import { runAnchorSend } from "../src/anchor-send-job.js";
import type { ChainRpcPort } from "../src/chain-rpc.js";

const BASE = "eip155:8453";
const FINALIZED = 40n;
const READS = { block: 12, block_hash: `0x${"ab".repeat(32)}`, block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore
const hexq = (n: bigint) => `0x${n.toString(16)}`;
// test credentials, made here: obviously not real
const API_ID = "organizations/test-org/apiKeys/e2e-test-key";
const apiKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const API_PEM = apiKey.export({ type: "pkcs8", format: "pem" });
const WALLET = (generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"); // prettier-ignore
const KEYS = cdpKeysOf(API_ID, API_PEM, WALLET);

/** A fake chain: the balance, the nonce, gas and fees; it keeps every raw transaction sent. */
const fakeChain = () => {
  const sent: string[] = [];
  const at = { finalized: FINALIZED };
  const answers: Record<string, (p: readonly unknown[]) => unknown> = {
    eth_getBalance: () => hexq(10n ** 18n),
    eth_getTransactionCount: () => hexq(at.finalized),
    eth_estimateGas: () => "0x5600",
    eth_feeHistory: () => ({ baseFeePerGas: [hexq(99n), hexq(100n)], reward: [[hexq(1n)]] }),
    eth_sendRawTransaction: (p) => {
      sent.push(String(p[0]));
      return baseTransactionHash(String(p[0]));
    },
  };
  const port: ChainRpcPort = (_s: ChainSource, call: ChainCall) => {
    const f = answers[call.method];
    const answer: ChainReadAnswer = f === undefined ? { result: "unavailable", code: "unreachable" } : { result: "ok", value: f(call.params) }; // prettier-ignore
    return Promise.resolve(answer);
  };
  return { port, sent, at };
};

type Mode = "up" | "down" | "refuses" | "answers_then_stop";
/** A fake CDP: it signs exactly the unsigned transaction it is asked for, with KEY. */
const fakeCdp = (KEY: Uint8Array) => {
  const ADDRESS = baseAnchorAddress(KEY);
  const state = { mode: "up" as Mode, requests: 0, asked: null as BaseAnchorFields | null };
  const post: CdpPost = (_url, _headers, body) => {
    state.requests += 1;
    if (state.mode === "down") return Promise.reject(new Error(`connect ECONNREFUSED ${API_ID}`));
    if (state.mode === "refuses")
      return Promise.resolve({ kind: "response", status: 403, finalUrl: "", body: Buffer.from('{"errorType":"policy_violation"}') } as unknown as BoundedRead); // prettier-ignore
    const f = state.asked;
    const tx = (JSON.parse(body) as { transaction: string }).transaction;
    if (f === null || tx !== unsignedBaseAnchor(f, ADDRESS)) throw new Error("fake CDP: not the asked transaction"); // prettier-ignore
    const answer = JSON.stringify({ signedTransaction: signBaseAnchor(f, KEY).raw });
    return Promise.resolve({ kind: "response", status: 200, finalUrl: "", body: Buffer.from(answer) } as unknown as BoundedRead); // prettier-ignore
  };
  if (KEYS === null) throw new Error("test keys refused");
  const cdp = cdpBaseSigner({ address: ADDRESS, keys: KEYS, post });
  const signer: BaseAnchorSigner = {
    address: ADDRESS,
    async sign(f) {
      state.asked = f;
      const s = await cdp.sign(f);
      // the worker stops after CDP's answer, before anything is recorded
      if (state.mode === "answers_then_stop") throw new Error("worker stopped");
      return s;
    },
  };
  return { state, signer, address: ADDRESS };
};

describePg(
  "the cdp signer through the Base sender and the send job (ADR-023a §4, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let day = 0;
    const lines: string[] = [];
    const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) => pgx.adminPool.query<T>(text, values); // prettier-ignore
    const sources = loadChainSources({ LEVYRAIL_CHAIN_RPC_BASE_1: "one|https://one.test/k", LEVYRAIL_CHAIN_RPC_BASE_2: "two|https://two.test/k" }).sources[BASE] ?? []; // prettier-ignore
    const setup = () => {
      const chain = fakeChain();
      const cdp = fakeCdp(new Uint8Array(randomBytes(32)));
      const sender = baseAnchorSender({ chain: BASE, signer: cdp.signer, minBalance: 1n, maxFeePerGas: 10n ** 9n, sources, send: chain.port, read: chain.port }); // prettier-ignore
      const run = (job: AnchorJob) => runAnchorSend(pgx.worker, { senders: new Map([[BASE, sender]]), log: (l) => lines.push(l) }, job, () => new Date()); // prettier-ignore
      return { chain, cdp, run };
    };
    const batch = async () => {
      day += 1;
      const cut = new Date(Date.UTC(2025, 5, 1 + day));
      const r = await q<{ id: string }>(
        `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 32, $3, j.id from j returning id`,
        [new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10), cut, randomBytes(32)],
      );
      return r.rows[0]?.id ?? "";
    };
    /** A claimed send job for the batch, as claim_anchor_jobs hands it out. */
    const claimed = async (
      b: string,
      kind: "anchor_send" | "anchor_check" = "anchor_send",
    ): Promise<AnchorJob> => {
      await q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and chain = $2 and status <> 'done'", [b, BASE]); // prettier-ignore
      const token = randomUUID();
      const leaseUntil = new Date(Date.now() + 600_000);
      const r = await q<{ id: string }>(
        `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $5, $1, $2, 'claimed', now(), $3, $4, 1) returning id`,
        [b, BASE, leaseUntil, token, kind],
      );
      return { jobId: r.rows[0]?.id ?? "", kind, batchId: b, chain: BASE, claims: 1, claimToken: token, leaseUntil }; // prettier-ignore
    };
    /** The batch's attempt is anchored, as the check job records it. */
    const anchored = async (b: string) => {
      const [a] = (await q<{ id: string; tx_id: string }>("select id, tx_id from receipt_anchor_attempts where batch_id = $1", [b])).rows; // prettier-ignore
      const check = await claimed(b, "anchor_check");
      await recordAnchorState(pgx.worker, { jobId: check.jobId, claimToken: check.claimToken }, { state: "anchored", attemptId: a?.id ?? "", evidence: { ...READS, tx_id: a?.tx_id ?? "" }, feePaid: 21_000n }); // prettier-ignore
    };
    const attempts = async (b: string) =>
    (await q<{ nonce: string; raw_tx: Buffer; tx_id: string; from_address: string }>("select nonce::text as nonce, raw_tx, tx_id, from_address from receipt_anchor_attempts where batch_id = $1 order by attempt", [b])).rows; // prettier-ignore

    beforeAll(async () => {
      pgx = await freshPostgres();
    });
    afterAll(async () => {
      await pgx.close();
    });
    beforeEach(() => {
      lines.length = 0;
    });

    it("two batches on two days: each sent once, on consecutive nonces, the bytes CDP signed and the local hash", async () => {
      const { chain, cdp, run } = setup();
      const [b1, b2] = [await batch(), await batch()];
      expect(await run(await claimed(b1))).toBe("sent");
      // the next day's batch waits while the address has an open attempt
      await anchored(b1);
      chain.at.finalized = FINALIZED + 1n;
      expect(await run(await claimed(b2))).toBe("sent");
      expect(cdp.state.requests).toBe(2);
      expect(chain.sent).toHaveLength(2);
      const [a1] = await attempts(b1);
      const [a2] = await attempts(b2);
      expect([a1?.nonce, a2?.nonce]).toEqual([String(FINALIZED), String(FINALIZED + 1n)]);
      for (const [a, raw] of [
        [a1, chain.sent[0]],
        [a2, chain.sent[1]],
      ] as const) {
        expect(`0x${Buffer.from(a?.raw_tx ?? []).toString("hex")}`).toBe(raw);
        expect(a?.tx_id).toBe(baseTransactionHash(raw ?? ""));
        expect(a?.from_address).toBe(cdp.address);
      }
      // a batch already sent is never sent again
      expect(await run(await claimed(b1))).not.toBe("sent");
      expect(chain.sent).toHaveLength(2);
    });

    it("never two sends for one day: a second job for the batch while its attempt is live asks CDP for nothing and sends nothing (C4 S1)", async () => {
      const { chain, cdp, run } = setup();
      const b = await batch();
      expect(await run(await claimed(b))).toBe("sent");
      expect([cdp.state.requests, chain.sent.length]).toEqual([1, 1]);
      // the attempt is sent, not yet anchored: a second job, then a third, for the same batch
      for (let i = 0; i < 2; i += 1) {
        const outcome = await run(await claimed(b));
        expect(outcome).not.toMatch(/^(sent|sent_unknown|signer_.*)$/);
      }
      expect([cdp.state.requests, chain.sent.length, (await attempts(b)).length]).toEqual([
        1, 1, 1,
      ]);
    });

    it("CDP down, refusing, or a stop after its answer: nothing recorded; the next try signs the same nonce and sends once", async () => {
      for (const mode of ["down", "refuses", "answers_then_stop"] as const) {
        const { chain, cdp, run } = setup();
        const b = await batch();

        cdp.state.mode = mode;
        const first = run(await claimed(b));
        if (mode === "answers_then_stop") await expect(first).rejects.toThrow("worker stopped");
        else expect(await first).toBe(mode === "down" ? "signer_unavailable" : "signer_refused");
        expect(await attempts(b)).toEqual([]);
        expect(chain.sent).toEqual([]);
        const asked = cdp.state.asked;
        cdp.state.mode = "up";
        expect(await run(await claimed(b))).toBe("sent");
        expect(cdp.state.asked?.nonce).toBe(asked?.nonce);
        expect((await attempts(b)).map((a) => a.nonce)).toEqual([String(FINALIZED)]);
        expect(chain.sent).toHaveLength(1);
      }
      // no credential, key id or CDP error text in a log line
      const all = lines.join("\n");
      for (const secret of [
        API_ID,
        "e2e-test-key",
        WALLET.slice(0, 24),
        "ECONNREFUSED",
        "policy_violation",
      ])
        expect(all).not.toContain(secret);
      expect(lines).toContain(`anchor_alert reason=anchor_signer_unavailable chain=${BASE}`);
      expect(lines).toContain(`anchor_alert reason=anchor_signer_refused chain=${BASE}`);
      // nor in any anchor row
      const rows = JSON.stringify((await q("select * from receipt_anchor_attempts")).rows) + JSON.stringify((await q("select * from receipt_anchor_events")).rows); // prettier-ignore
      for (const secret of [API_ID, "e2e-test-key", WALLET.slice(0, 24)])
        expect(rows).not.toContain(secret);
    });
  },
);

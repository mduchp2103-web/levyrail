// REAL POSTGRES: migration 0135 (ADR-023 PR 4d, §5.3, §6.1): anchor_job_input, the read of the
// send and check jobs. Only levyrail_worker calls it, with a live claim of an anchor_send or
// anchor_check job; it returns the batch's record fields and the (batch, chain)'s attempts that
// are not final. The anchor tables are global and hold no tenant data; the tenant case checks that
// an org's context (A and B) gives the API role nothing. Batches and claimed jobs are written here
// as the tables' owner; attempts and states through the worker's own functions.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AnchorDbError, anchorJobInput, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");
const evm = () => `0x${hex(20)}`;
const FN = "anchor_job_input(uuid, uuid)";
const ROLES = ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker"];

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

type Job = { job: string; token: string };
type Row = {
  chain: string;
  period: string;
  tree_size: number;
  root: Buffer;
  anchored: boolean;
  attempt_id: string | null;
  attempt: number | null;
  from_address: string | null;
  tx_id: string | null;
  nonce: string | null;
  last_valid_block_height: string | null;
  recorded_at: string | null;
  sent_at: string | null;
  last_state: string | null;
};

describePg("anchor_job_input (0135, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs = {} as Record<"A" | "B", string>;
  let day = 0;

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** A batch of size 16 with a fresh root; its period is the day before its cut. */
  const batch = async () => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const root = randomBytes(32);
    const period = new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10);
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
      [period, cut, root],
    );
    return { b: r.rows[0]?.id ?? "", root, period };
  };
  const claimed = async (b: string | null, chain: string | null, kind = "anchor_send") => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $1, $2, $3, 'claimed', now(), now() + interval '10 minutes', $4, 1)
       returning id`,
      [kind, b, chain, token],
    );
    return { job: r.rows[0]?.id ?? "", token };
  };
  const attempt = (j: Job, chain: string, from: string, nonce: bigint | null = null) => {
    const solana = chain.startsWith("solana:");
    const n = nonce === null ? null : nonce.toString();
    return queryRows<{ id: string }>(
      pgx.worker,
      sql`select record_anchor_attempt(${j.job}::uuid, ${j.token}::uuid, ${from},
            ${randomBytes(120)}, ${solana ? b58(88) : `0x${hex(32)}`}, ${n}::bigint, ${n}::bigint,
            ${solana ? b58(44) : null}, ${solana ? "1000" : null}::bigint) as id`,
    ).then((r) => r[0]?.id ?? "");
  };
  const state = (j: Job, s: string, attemptId: string | null, extra: string) =>
    pgx.worker.execute(
      sql.raw(`select record_anchor_state('${j.job}'::uuid, '${j.token}'::uuid, '${s}', null,
        ${attemptId === null ? "null" : `'${attemptId}'`}::uuid, null, ${extra})`),
    );
  const input = (j: Job) =>
    queryRows<Row>(
      pgx.worker,
      sql`select * from anchor_job_input(${j.job}::uuid, ${j.token}::uuid)`,
    );
  const done = (b: string, kind: string) =>
    q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and kind = $2", [b, kind]); // prettier-ignore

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
    const query = sql`select * from anchor_job_input(gen_random_uuid(), gen_random_uuid())`;
    for (const ctx of [null, orgs.A, orgs.B])
      await expectDbError(
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query)),
        /permission denied for function anchor_job_input/,
      );
  });

  it("a send job with no attempt: one row, the batch's record fields, no attempt", async () => {
    const { b, root, period } = await batch();
    const rows = await input(await claimed(b, BASE));
    expect(rows).toHaveLength(1);
    const [r] = rows;
    expect(r?.chain).toBe(BASE);
    expect(r?.period).toBe(period);
    expect(r?.tree_size).toBe(16);
    expect(Buffer.from(r?.root ?? []).equals(root)).toBe(true);
    expect(r?.anchored).toBe(false);
    expect([r?.attempt_id, r?.attempt, r?.tx_id, r?.nonce, r?.sent_at, r?.last_state]).toEqual([null, null, null, null, null, null]); // prettier-ignore
  });

  it("a recorded attempt is listed to the reclaimed send job and to the check job, sent or not", async () => {
    const { b } = await batch();
    const send = await claimed(b, BASE);
    const from = evm();
    const id = await attempt(send, BASE, from, 4n);
    const first = await input(send);
    expect(first.map((r) => [r.attempt_id, r.attempt, r.from_address, r.nonce, r.sent_at, r.last_state])).toEqual([[id, 1, from, "4", null, null]]); // prettier-ignore
    expect(first[0]?.tx_id).toMatch(/^0x[0-9a-f]{64}$/);
    expect(first[0]?.recorded_at).toEqual(expect.any(String));
    await state(send, "sent", id, "true, null, null");
    await done(b, "anchor_check");
    const check = await claimed(b, BASE, "anchor_check");
    const rows = await input(check);
    expect(rows.map((r) => r.attempt_id)).toEqual([id]);
    expect(rows[0]?.sent_at).toEqual(expect.any(String));
    expect(rows[0]?.last_state).toBe("sent");
    // 24 hours on (written past the guard as the owner), unknown: the attempt stays listed, unknown
    const cl = await pgx.adminPool.connect();
    try {
      await cl.query("set session_replication_role = replica");
      await cl.query("update receipt_anchor_attempts set recorded_at = recorded_at - interval '25 hours' where id = $1", [id]); // prettier-ignore
    } finally {
      await cl.query("set session_replication_role = origin");
      cl.release();
    }
    await state(check, "unknown", id, "null, null, null");
    await done(b, "anchor_check");
    const later = await input(await claimed(b, BASE, "anchor_check"));
    expect(later.map((r) => [r.attempt_id, r.last_state])).toEqual([[id, "unknown"]]);
  });

  it("only the job's own batch and chain: another batch's and another chain's attempts are not listed", async () => {
    const one = await batch();
    const two = await batch();
    const s1 = await claimed(one.b, SOLANA);
    const s2 = await claimed(two.b, SOLANA);
    const a2 = await attempt(s2, SOLANA, b58(44));
    const base1 = await claimed(one.b, BASE);
    await attempt(base1, BASE, evm(), 0n);
    expect((await input(s1)).map((r) => r.attempt_id)).toEqual([null]);
    const rows = await input(s2);
    expect(rows.map((r) => [r.chain, r.attempt_id])).toEqual([[SOLANA, a2]]);
    expect(rows[0]?.last_valid_block_height).toBe("1000");
    expect(rows[0]?.nonce).toBeNull();
  });

  it("a final attempt is not listed: a Solana expiry, then the new attempt is", async () => {
    const { b } = await batch();
    const send = await claimed(b, SOLANA);
    const old = await attempt(send, SOLANA, b58(44));
    await state(send, "sent", old, "true, null, null");
    await done(b, "anchor_check");
    const check = await claimed(b, SOLANA, "anchor_check");
    await state(check, "expired", old, `null, '{"finalized_block_height": 1001, "signature_found": false, "sources": ["s1", "s2"]}'::jsonb, null`); // prettier-ignore
    await done(b, "anchor_send");
    const again = await claimed(b, SOLANA);
    expect((await input(again)).map((r) => r.attempt_id)).toEqual([null]);
    const next = await attempt(again, SOLANA, b58(44));
    expect((await input(again)).map((r) => [r.attempt_id, r.attempt])).toEqual([[next, 2]]);
  });

  it("an anchored (batch, chain): anchored is true and no attempt is listed", async () => {
    const { b } = await batch();
    const send = await claimed(b, SOLANA);
    const id = await attempt(send, SOLANA, b58(44));
    await state(send, "sent", id, "true, null, null");
    await done(b, "anchor_check");
    const check = await claimed(b, SOLANA, "anchor_check");
    const reads = { block: 300_000_123, block_time: "2026-12-17T00:16:04.000Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore
    const tx = (await q<{ tx_id: string }>("select tx_id from receipt_anchor_attempts where id = $1", [id])).rows[0]?.tx_id; // prettier-ignore
    await state(
      check,
      "anchored",
      id,
      `null, '${JSON.stringify({ ...reads, tx_id: tx })}'::jsonb, 5000`,
    );
    // the anchored state ends the check job; a later job of the (batch, chain) reads it
    await done(b, "anchor_send");
    const rows = await input(await claimed(b, SOLANA, "anchor_check"));
    expect(rows.map((r) => [r.anchored, r.attempt_id])).toEqual([[true, null]]);
  });

  it("the claim: a build job is refused, a token or lease that is gone is 55P03", async () => {
    const { b } = await batch();
    const build = await claimed(null, null, "anchor_build");
    expect(await sqlstate(input(build))).toBe("23514");
    const send = await claimed(b, BASE);
    expect(await sqlstate(input({ job: send.job, token: randomUUID() }))).toBe("55P03");
    await q("update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1", [send.job]); // prettier-ignore
    expect(await sqlstate(input(send))).toBe("55P03");
  });

  it("anchorJobInput: bigints, dates and the root's bytes; a refusal is AnchorDbError with its code", async () => {
    const { b, root, period } = await batch();
    const send = await claimed(b, BASE);
    const claim = { jobId: send.job, claimToken: send.token };
    expect(await anchorJobInput(pgx.worker, claim)).toEqual({
      chain: BASE,
      period,
      treeSize: 16,
      root: new Uint8Array(root),
      anchored: false,
      attempts: [],
    });
    const from = evm();
    const id = await attempt(send, BASE, from, 2n ** 62n);
    const got = await anchorJobInput(pgx.worker, claim);
    expect(got.attempts).toHaveLength(1);
    const [a] = got.attempts;
    expect([a?.attemptId, a?.attempt, a?.fromAddress, a?.nonce, a?.lastValidBlockHeight, a?.sentAt]).toEqual([id, 1, from, 2n ** 62n, null, null]); // prettier-ignore
    expect(a?.recordedAt).toBeInstanceOf(Date);
    expect(Math.abs((a?.recordedAt.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    const sol = await claimed((await batch()).b, SOLANA);
    await attempt(sol, SOLANA, b58(44));
    const s = await anchorJobInput(pgx.worker, { jobId: sol.job, claimToken: sol.token });
    expect([s.attempts[0]?.nonce, s.attempts[0]?.lastValidBlockHeight]).toEqual([null, 1000n]);
    const build = await claimed(null, null, "anchor_build");
    const err = await anchorJobInput(pgx.worker, { jobId: build.job, claimToken: build.token }).catch((e: unknown) => e); // prettier-ignore
    expect(err).toBeInstanceOf(AnchorDbError);
    expect((err as AnchorDbError).code).toBe("23514");
  });

  it("several open attempts come oldest first: a person's replacement on the nonce (§5.3 item 4)", async () => {
    const { b } = await batch();
    const send = await claimed(b, BASE);
    const from = evm();
    const first = await attempt(send, BASE, from, 0n);
    await state(send, "sent", first, "true, null, null");
    const replacement = (
      await q<{ id: string }>(
        "select record_anchor_manual($1, $2, 'replace', 'an operator', $3, null, $4, $5) as id",
        [b, BASE, first, randomBytes(90), `0x${hex(32)}`],
      )
    ).rows[0]?.id;
    await done(b, "anchor_check");
    const check = await claimed(b, BASE, "anchor_check");
    const rows = await input(check);
    expect(rows.map((r) => [r.attempt_id, r.attempt, r.nonce, r.last_state])).toEqual([[first, 1, "0", "sent"], [replacement, 2, "0", null]]); // prettier-ignore
    const typed = await anchorJobInput(pgx.worker, { jobId: check.job, claimToken: check.token });
    expect(typed.attempts.map((a) => [a.attemptId, a.attempt, a.lastState])).toEqual([[first, 1, "sent"], [replacement, 2, null]]); // prettier-ignore
    expect(typed.attempts[0]?.sentAt).toBeInstanceOf(Date);
    expect(typed.attempts[1]?.sentAt).toBeNull();
  });
});

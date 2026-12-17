// REAL POSTGRES: migration 0129 (ADR-023 PR 3b-ii(c), §5.3 items 4 and 7, §6.1):
// record_anchor_manual, a person's steps run by the ops script as the tables' owner. No runtime
// role executes it. The worker's own steps (record_anchor_attempt, record_anchor_state) set up
// each case; the anchor tables are global and hold no tenant data.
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
const FN = "record_anchor_manual(uuid, text, text, text, uuid, text, bytea, text)";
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

describePg("record_anchor_manual (0129, real Postgres)", () => {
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
  /** The worker's step; the reads of an outcome carry the named attempt's own tx_id (0128). */
  const record = async (j: Job, s: St) => {
    let evidence = s.evidence ?? null;
    if (
      evidence !== null &&
      s.attempt !== undefined &&
      s.attempt !== null &&
      !("tx_id" in evidence)
    ) {
      const r = await q<{ tx_id: string }>("select tx_id from receipt_anchor_attempts where id = $1", [s.attempt]); // prettier-ignore
      evidence = { ...evidence, tx_id: r.rows[0]?.tx_id };
    }
    return queryRows<{ seq: number }>(
      pgx.worker,
      sql`select record_anchor_state(${j.job}::uuid, ${j.token}::uuid, ${s.state}, ${s.reason ?? null},
            ${s.attempt ?? null}::uuid, ${s.from ?? null}, ${s.sent ?? null}::boolean,
            ${evidence === null ? null : JSON.stringify(evidence)}::jsonb,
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
  type M = {
    attempt?: string | null;
    from?: string | null;
    raw?: Buffer | null;
    tx?: string | null;
  };
  /** The ops script's call: as the tables' owner. */
  const manual = (b: string, chain: string, action: string, person: string, m: M = {}) =>
    q<{ id: string }>("select record_anchor_manual($1, $2, $3, $4, $5, $6, $7, $8) as id", [
      b, chain, action, person, m.attempt ?? null, m.from ?? null, m.raw ?? null, m.tx ?? null,
    ]).then((r) => r.rows[0]?.id ?? ""); // prettier-ignore
  const events = async (b: string) =>
    (
      await q<{
        state: string;
        reason: string | null;
        from_address: string | null;
        attempt_id: string | null;
        made_by: string;
      }>(
        "select state, reason, from_address, attempt_id, made_by from receipt_anchor_events where batch_id = $1 order by seq",
        [b],
      )
    ).rows.map((e) => [e.state, e.reason, e.from_address, e.attempt_id, e.made_by]);
  const close = (b: string) =>
    q("update receipt_anchor_jobs set status = 'done', lease_until = null, claim_token = null where batch_id = $1 and status <> 'done'", [b]); // prettier-ignore
  /** A Base batch with an attempt recorded and sent; no job left open. */
  const baseSent = async (from = evm()) => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const id = await attempt(send, BASE, { from, nonce: 0n, finalized: 0n });
    await record(send, { state: "sent", attempt: id, sent: false });
    await close(b);
    return { b, id, from };
  };
  const ANCHORED = { block: 1, block_hash: `0x${"ab".repeat(32)}`, block_time: "2026-12-17T00:16:04Z", read_at: "2026-12-17T00:17:00Z", sources: ["s1", "s2"] }; // prettier-ignore
  const REVERTED = { ...ANCHORED, receipt_status: 0 };
  const sentAt = async (id: string) =>
    (await q<{ sent: boolean }>("select sent_at is not null as sent from receipt_anchor_attempts where id = $1", [id])).rows[0]?.sent; // prettier-ignore

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) orgs[k] = await createOrg(pgx.admin, k);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("no runtime role executes it, nor PUBLIC; the API role cannot in org A's, B's or no context", async () => {
    const rows = (
      await q<{ role: string; ok: boolean }>(
        `select r as role, has_function_privilege(r, $1, 'EXECUTE') as ok from unnest($2::text[]) r`,
        [FN, ROLES],
      )
    ).rows;
    expect(rows.map((r) => [r.role, r.ok])).toEqual(ROLES.map((r) => [r, false]));
    const pub = await q<{ n: number }>(
      "select count(*)::int as n from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = $1::regprocedure and a.grantee = 0",
      [FN],
    );
    expect(pub.rows[0]?.n).toBe(0);
    const query = sql`select record_anchor_manual(gen_random_uuid(), ${BASE}, 'rebroadcast', 'x', gen_random_uuid(), null, null, null)`; // prettier-ignore
    for (const ctx of [null, orgs.A, orgs.B])
      await expectDbError(
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query)),
        /permission denied for function record_anchor_manual/,
      );
    await expectDbError(
      pgx.worker.execute(query),
      /permission denied for function record_anchor_manual/,
    );
  });

  it("the person is a short note and never the worker", async () => {
    const s = await baseSent();
    for (const person of ["worker", " Worker ", "WOR KER", "wor-ker.", "", "x".repeat(201),
      "worker\u200b", "worker\u00a0", "work\u00ader", "\ufeffworker", "w\u043erker", "op\none", "@op"]) // prettier-ignore
      expect([person, await sqlstate(manual(s.b, BASE, "rebroadcast", person, { attempt: s.id }))]).toEqual([person, "23514"]); // prettier-ignore
    expect(await events(s.b)).toHaveLength(1);
    await manual(s.b, BASE, "rebroadcast", "ops.one@example-2", { attempt: s.id });
  });

  it("rebroadcast: the latest live attempt, no bytes; sent_at marked once; a check queued in a minute", async () => {
    const s = await baseSent();
    expect(await sentAt(s.id)).toBe(false);
    for (const m of [
      { attempt: s.id, raw: randomBytes(10) },
      { attempt: s.id, tx: `0x${hex(32)}` },
      { attempt: s.id, from: s.from },
      {},
    ])
      // prettier-ignore
      expect(await sqlstate(manual(s.b, BASE, "rebroadcast", "an operator", m))).toBe("23514");
    await manual(s.b, BASE, "rebroadcast", "an operator", { attempt: s.id });
    expect(await sentAt(s.id)).toBe(true);
    expect((await events(s.b)).at(-1)).toEqual(["sent", "manual_rebroadcast", null, s.id, "an operator"]); // prettier-ignore
    expect((await jobs(s.b, BASE)).at(-1)).toEqual(["anchor_check", "queued", 1]);
    // A second rebroadcast queues no second check.
    await manual(s.b, BASE, "rebroadcast", "an operator", { attempt: s.id });
    expect((await jobs(s.b, BASE)).filter((j) => j[1] === "queued")).toHaveLength(1);
    // Solana too.
    const sb = await batch();
    const send = await claimed(sb, SOLANA);
    const sid = await attempt(send, SOLANA, { from: b58(44) });
    await record(send, { state: "sent", attempt: sid, sent: true });
    await close(sb);
    await manual(sb, SOLANA, "rebroadcast", "an operator", { attempt: sid });
    expect((await events(sb)).at(-1)?.[1]).toBe("manual_rebroadcast");
  });

  it("replace: the stored address and nonce, a new tx_id, recorded before it is sent; then replacement_sent", async () => {
    const s = await baseSent();
    const tx = `0x${hex(32)}`;
    const used = (await q<{ tx: string }>("select tx_id as tx from receipt_anchor_attempts where id = $1", [s.id])).rows[0]?.tx ?? ""; // prettier-ignore
    expect(await sqlstate(manual(s.b, BASE, "replace", "an operator", { attempt: s.id, raw: randomBytes(90), tx: used }))).toBe("23505"); // prettier-ignore
    expect(await sqlstate(manual(s.b, BASE, "replace", "an operator", { attempt: s.id, raw: randomBytes(90), tx, from: evm() }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(manual(s.b, BASE, "replace", "an operator", { attempt: s.id, tx }))).toBe("23514"); // prettier-ignore
    const r = await manual(s.b, BASE, "replace", "an operator", { attempt: s.id, raw: randomBytes(90), tx }); // prettier-ignore
    const row = (await q<{ from_address: string; nonce: string; attempt: number; made_by: string; sent: boolean }>(
      "select from_address, nonce::text as nonce, attempt, made_by, sent_at is not null as sent from receipt_anchor_attempts where id = $1", [r],
    )).rows[0]; // prettier-ignore
    expect(row).toEqual({ from_address: s.from, nonce: "0", attempt: 2, made_by: "an operator", sent: false }); // prettier-ignore
    expect(await events(s.b)).toHaveLength(1);
    // The worker's attempt is not a replacement; the replacement is sent once.
    expect(await sqlstate(manual(s.b, BASE, "replacement_sent", "an operator", { attempt: s.id }))).toBe("23514"); // prettier-ignore
    await manual(s.b, BASE, "replacement_sent", "an operator", { attempt: r });
    expect(await sentAt(r)).toBe(true);
    expect((await events(s.b)).at(-1)).toEqual(["sent", "manual_replacement", null, r, "an operator"]); // prettier-ignore
    expect(await sqlstate(manual(s.b, BASE, "replacement_sent", "an operator", { attempt: r }))).toBe("23514"); // prettier-ignore
    // Both live: the check may record either as anchored; then nothing more.
    await close(s.b);
    await record(await claimed(s.b, BASE, "anchor_check"), { state: "anchored", attempt: r, evidence: ANCHORED, fee: 5n }); // prettier-ignore
    for (const [action, m] of [
      ["rebroadcast", { attempt: s.id }],
      ["replace", { attempt: s.id, raw: randomBytes(90), tx: `0x${hex(32)}` }],
    ] as const)
      expect(await sqlstate(manual(s.b, BASE, action, "an operator", m))).toBe("23514");
    // Solana has no nonce to replace on.
    expect(await sqlstate(manual(s.b, SOLANA, "replace", "an operator", { attempt: s.id, raw: randomBytes(90), tx: b58(88) }))).toBe("23514"); // prettier-ignore
  });

  it("rebroadcast refuses an older live attempt, and one with no sent yet; another batch's attempt is refused", async () => {
    const s = await baseSent();
    const r = await manual(s.b, BASE, "replace", "an operator", { attempt: s.id, raw: randomBytes(90), tx: `0x${hex(32)}` }); // prettier-ignore
    expect(await sqlstate(manual(s.b, BASE, "rebroadcast", "an operator", { attempt: s.id }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(manual(s.b, BASE, "rebroadcast", "an operator", { attempt: r }))).toBe("23514"); // prettier-ignore
    await manual(s.b, BASE, "replacement_sent", "an operator", { attempt: r });
    await manual(s.b, BASE, "rebroadcast", "an operator", { attempt: r });
    const other = await baseSent();
    expect(await sqlstate(manual(s.b, BASE, "rebroadcast", "an operator", { attempt: other.id }))).toBe("23514"); // prettier-ignore
  });

  it("a final attempt on a batch that is not anchored: rebroadcast, replace and replacement_sent are refused", async () => {
    const t = await baseSent();
    const rt = await manual(t.b, BASE, "replace", "an operator", { attempt: t.id, raw: randomBytes(90), tx: `0x${hex(32)}` }); // prettier-ignore
    // The worker's attempt was included and reverted: both on its nonce are final; the batch is not anchored.
    await record(await claimed(t.b, BASE, "anchor_check"), { state: "failed", attempt: t.id, evidence: REVERTED, fee: 21000n }); // prettier-ignore
    await close(t.b);
    for (const [action, m] of [
      ["rebroadcast", { attempt: t.id }],
      ["replace", { attempt: t.id, raw: randomBytes(90), tx: `0x${hex(32)}` }],
      ["replacement_sent", { attempt: rt }],
    ] as const)
      expect([action, await sqlstate(manual(t.b, BASE, action, "an operator", m))]).toEqual([action, "23514"]); // prettier-ignore
    // Solana: replace and replacement_sent are Base only, even with Solana's own attempt.
    const sb = await batch();
    const send = await claimed(sb, SOLANA);
    const sid = await attempt(send, SOLANA, { from: b58(44) });
    await record(send, { state: "sent", attempt: sid, sent: true });
    await close(sb);
    expect(await sqlstate(manual(sb, SOLANA, "replace", "an operator", { attempt: sid, raw: randomBytes(90), tx: b58(88) }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(manual(sb, SOLANA, "replacement_sent", "an operator", { attempt: sid }))).toBe("23514"); // prettier-ignore
  });

  it("while the worker's send is in flight: no person's step before its sent; then the check is never dropped", async () => {
    const b = await batch();
    const send = await claimed(b, BASE);
    const from = evm();
    const id = await attempt(send, BASE, { from, nonce: 0n, finalized: 0n });
    for (const [action, m] of [
      ["rebroadcast", { attempt: id }],
      ["replace", { attempt: id, raw: randomBytes(90), tx: `0x${hex(32)}` }],
    ] as const)
      expect([action, await sqlstate(manual(b, BASE, action, "an operator", m))]).toEqual([action, "23514"]); // prettier-ignore
    // The worker's sent still goes through, and its job ends.
    await record(send, { state: "sent", attempt: id, sent: false });
    expect(await jobs(b, BASE)).toEqual([["anchor_send", "done", null], ["anchor_check", "queued", 1]]); // prettier-ignore
    // A claimed check covers the rebroadcast: no second check.
    await q("update receipt_anchor_jobs set status = 'claimed', lease_until = now() + interval '5 minutes', claim_token = gen_random_uuid() where batch_id = $1 and kind = 'anchor_check'", [b]); // prettier-ignore
    await manual(b, BASE, "rebroadcast", "an operator", { attempt: id });
    expect((await jobs(b, BASE)).filter((j) => j[0] === "anchor_check")).toHaveLength(1);
    // A queued send of the key (a claimed send, a queued check) becomes the check, due within a minute.
    await close(b);
    await q("insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims) values (gen_random_uuid(), 'anchor_send', $1, $2, 'claimed', now(), now() + interval '5 minutes', gen_random_uuid(), 1)", [b, BASE]); // prettier-ignore
    await q("insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after) values (gen_random_uuid(), 'anchor_send', $1, $2, 'queued', now() + interval '6 hours')", [b, BASE]); // prettier-ignore
    await manual(b, BASE, "rebroadcast", "an operator", { attempt: id });
    expect((await jobs(b, BASE)).filter((j) => j[1] === "queued")).toEqual([["anchor_check", "queued", 1]]); // prettier-ignore
    // A queued check due later is brought forward.
    await q("update receipt_anchor_jobs set run_after = now() + interval '30 minutes' where batch_id = $1 and status = 'queued'", [b]); // prettier-ignore
    await manual(b, BASE, "rebroadcast", "an operator", { attempt: id });
    expect((await jobs(b, BASE)).filter((j) => j[1] === "queued")).toEqual([["anchor_check", "queued", 1]]); // prettier-ignore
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

  it("locks: Base waits on the attempt's address and on the batch; Solana on the batch", async () => {
    const s = await baseSent();
    expect(await whileHeld(`receipt_anchor_address:${BASE}:${s.from}`, () => manual(s.b, BASE, "rebroadcast", "an operator", { attempt: s.id }))).toBe(true); // prettier-ignore
    expect(await whileHeld(`receipt_anchor_batch:${s.b}`, () => manual(s.b, BASE, "rebroadcast", "an operator", { attempt: s.id }))).toBe(true); // prettier-ignore
    const sb = await batch();
    const send = await claimed(sb, SOLANA);
    const sid = await attempt(send, SOLANA, { from: b58(44) });
    await record(send, { state: "sent", attempt: sid, sent: true });
    expect(await whileHeld(`receipt_anchor_batch:${sb}`, () => manual(sb, SOLANA, "rebroadcast", "an operator", { attempt: sid }))).toBe(true); // prettier-ignore
    const seqs = await q<{ seq: number }>("select seq from receipt_anchor_events where batch_id = $1 order by seq", [s.b]); // prettier-ignore
    expect(seqs.rows.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it("clear_key_alert: only an open alert, on its batch; a second clear is refused; the send goes on", async () => {
    const b = await batch();
    const from = evm();
    const send = await claimed(b, BASE);
    await record(send, { state: "failed", reason: "nonce_consumed", from });
    expect(await sqlstate(attempt(await claimed(await batch(), BASE), BASE, { from, nonce: 3n, finalized: 3n }))).toBe("LRA03"); // prettier-ignore
    expect(await sqlstate(manual(await batch(), BASE, "clear_key_alert", "an operator", { from }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(manual(b, BASE, "clear_key_alert", "an operator", { from: evm() }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(manual(b, SOLANA, "clear_key_alert", "an operator", { from: b58(44) }))).toBe("23514"); // prettier-ignore
    await manual(b, BASE, "clear_key_alert", "an operator", { from });
    expect((await events(b)).at(-1)).toEqual(["failed", "key_alert_cleared", from, null, "an operator"]); // prettier-ignore
    // The send job's 1-hour deferral is pulled forward: the send runs now, and no second one.
    expect((await jobs(b, BASE)).filter((j) => j[1] === "queued")).toEqual([["anchor_send", "queued", 0]]); // prettier-ignore
    expect(await sqlstate(manual(b, BASE, "clear_key_alert", "another operator", { from }))).toBe("23514"); // prettier-ignore
    // The address sends again.
    const next = await claimed(await batch(), BASE);
    expect(await attempt(next, BASE, { from, nonce: 3n, finalized: 3n })).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    // With no send left, the clear queues one now.
    const b2 = await batch();
    const from2 = evm();
    const send2 = await claimed(b2, BASE);
    await record(send2, { state: "failed", reason: "nonce_consumed", from: from2 });
    await close(b2);
    await manual(b2, BASE, "clear_key_alert", "an operator", { from: from2 });
    expect((await jobs(b2, BASE)).at(-1)).toEqual(["anchor_send", "queued", 0]);
  });

  it("clear_key_alert: with two alerts on an address, only the latest's batch clears it; never on an anchored batch", async () => {
    const from = evm();
    const b1 = await batch();
    await record(await claimed(b1, BASE), { state: "failed", reason: "nonce_consumed", from });
    const b2 = await batch();
    await record(await claimed(b2, BASE), { state: "failed", reason: "nonce_consumed", from });
    expect(await sqlstate(manual(b1, BASE, "clear_key_alert", "an operator", { from }))).toBe("23514"); // prettier-ignore
    await manual(b2, BASE, "clear_key_alert", "an operator", { from });
    // An alert whose batch was anchored meanwhile (from another address) is not cleared there.
    const x = evm();
    const s = await baseSent();
    await q("insert into receipt_anchor_events (id, batch_id, chain, seq, state, reason, from_address, made_by) select gen_random_uuid(), $1, $2, max(seq) + 1, 'failed', 'nonce_consumed', $3, 'worker' from receipt_anchor_events where batch_id = $1", [s.b, BASE, x]); // prettier-ignore
    await close(s.b);
    await record(await claimed(s.b, BASE, "anchor_check"), { state: "anchored", attempt: s.id, evidence: ANCHORED, fee: 5n }); // prettier-ignore
    expect(await sqlstate(manual(s.b, BASE, "clear_key_alert", "an operator", { from: x }))).toBe("23514"); // prettier-ignore
  });
});

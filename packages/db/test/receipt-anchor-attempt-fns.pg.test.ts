// REAL POSTGRES: migration 0125 (ADR-023 PR 3b-ii(a), §5.3 items 1 and 7, §6): the Base nonce and the
// record of an attempt before it is sent. Only levyrail_worker calls the two functions, with a live
// claim of an anchor_send job. The anchor tables are global and hold no tenant data; the tenant
// cases check that an org's context (A and B) gives the API role nothing. Batches, jobs, events
// and a person's replacement attempt, which these functions do not write, are written here as the
// tables' owner.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const SEPOLIA = "eip155:84532";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n: number) => Array.from(randomBytes(n), (x) => B58[x % B58.length]).join("");
const hex = (n: number) => randomBytes(n).toString("hex");
const evm = () => `0x${hex(20)}`;
const PUBLIC = ["anchor_next_nonce(uuid, uuid, text, bigint)",
  "record_anchor_attempt(uuid, uuid, text, bytea, text, bigint, bigint, text, bigint)"]; // prettier-ignore
const INTERNAL = ["anchor_send_claim(uuid, uuid)", "anchor_attempt_final(uuid)",
  "anchor_key_alert_open(text, text)", "anchor_nonce_after(text, text)"]; // prettier-ignore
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

describePg("receipt anchor nonce and attempt functions (0125, real Postgres)", () => {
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
  const nextNonce = (j: { job: string; token: string }, address: string, finalized: bigint) =>
    queryRows<{ n: string }>(
      pgx.worker,
      sql`select anchor_next_nonce(${j.job}::uuid, ${j.token}::uuid, ${address}, ${finalized.toString()}::bigint)::text as n`,
    ).then((r) => BigInt(r[0]?.n ?? "-1"));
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
  /** An event as the owner writes it (the state functions come in PR 3b-ii(b)). */
  const event = async (
    b: string,
    chain: string,
    state: string,
    over: Record<string, unknown> = {},
  ) => {
    const v: Record<string, unknown> = { chain, state, made_by: "worker", ...over };
    if (state === "anchored" || state === "expired" || (state === "failed" && v.reason == null))
      v.evidence = { block: 1 };
    const cols = Object.keys(v);
    await q(
      `insert into receipt_anchor_events (id, batch_id, seq, ${cols.join(", ")})
       select gen_random_uuid(), $1, coalesce(max(seq), 0) + 1, ${cols.map((_, i) => `$${String(i + 2)}`).join(", ")}
         from receipt_anchor_events where batch_id = $1`,
      [b, ...Object.values(v)],
    );
  };
  const row = async (id: string) =>
    (
      await q<Record<string, unknown>>(
        `select batch_id, chain, attempt, from_address, nonce::text, made_by, sent_at, fee_paid
           from receipt_anchor_attempts where id = $1`,
        [id],
      )
    ).rows[0];
  const count = async (chain: string, from: string) =>
    Number(
      (
        await q<{ n: string }>(
          "select count(*) as n from receipt_anchor_attempts where chain = $1 and from_address = $2",
          [chain, from],
        )
      ).rows[0]?.n,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) orgs[k] = await createOrg(pgx.admin, k);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("grants: only levyrail_worker executes the two functions; the four helpers are nobody's", async () => {
    const rows = (
      await q<{ fn: string; role: string; ok: boolean }>(
        `select f as fn, r as role, has_function_privilege(r, f, 'EXECUTE') as ok
           from unnest($1::text[]) f, unnest($2::text[]) r`,
        [[...PUBLIC, ...INTERNAL], ROLES],
      )
    ).rows;
    for (const r of rows)
      expect([r.fn, r.role, r.ok]).toEqual([
        r.fn,
        r.role,
        r.role === "levyrail_worker" && PUBLIC.includes(r.fn),
      ]);
    const defs = await q<{ name: string; definer: boolean; config: string[] | null; pub: number }>(
      `select p.proname as name, p.prosecdef as definer, p.proconfig as config,
              (select count(*)::int from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                where a.grantee = 0) as pub
         from pg_proc p where p.oid = any($1::regprocedure[]) order by 1`,
      [[...PUBLIC, ...INTERNAL]],
    );
    expect(defs.rows.length).toBe(6);
    for (const d of defs.rows) {
      expect(d.definer).toBe(["anchor_next_nonce", "record_anchor_attempt"].includes(d.name));
      expect(d.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      expect(d.pub).toBe(0);
    }
  });

  it("by trying: the API role, in org A's or B's context or none, calls neither", async () => {
    const j = await claimed(await batch(), BASE);
    for (const ctx of [orgs.A, orgs.B, null]) {
      const run = (query: ReturnType<typeof sql>) =>
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query));
      await expectDbError(
        run(sql`select anchor_next_nonce(${j.job}::uuid, ${j.token}::uuid, ${evm()}, 0)`),
        /permission denied/,
      );
      await expectDbError(
        run(
          sql`select record_anchor_attempt(${j.job}::uuid, ${j.token}::uuid, ${evm()}, '\\x01'::bytea,
                ${`0x${hex(32)}`}, 0, 0, null, null)`,
        ),
        /permission denied/,
      );
    }
    expect(
      (await q("select 1 from receipt_anchor_attempts where batch_id = (select batch_id from receipt_anchor_jobs where id = $1)", [j.job])).rows, // prettier-ignore
    ).toEqual([]);
  });

  it("a live claim of an anchor_send job only: another kind, a wrong or ended token are refused", async () => {
    const b = await batch();
    const check = await claimed(b, BASE, "anchor_check");
    expect(await sqlstate(nextNonce(check, evm(), 0n))).toBe("23514");
    expect(await sqlstate(attempt(check, BASE, { from: evm(), nonce: 0n, finalized: 0n }))).toBe("23514"); // prettier-ignore
    const send = await claimed(b, SEPOLIA);
    const from = evm();
    expect(await sqlstate(attempt({ ...send, token: randomUUID() }, SEPOLIA, { from, nonce: 0n, finalized: 0n }))).toBe("55P03"); // prettier-ignore
    await q("update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1", [send.job]); // prettier-ignore
    expect(await sqlstate(nextNonce(send, from, 0n))).toBe("55P03");
    expect(await sqlstate(attempt(send, SEPOLIA, { from, nonce: 0n, finalized: 0n }))).toBe("55P03"); // prettier-ignore
    expect(await count(SEPOLIA, from)).toBe(0);
  });

  it("anchor_next_nonce: the nonce read at finalized for a new address, then one above the highest recorded, per chain and address", async () => {
    const from = evm();
    const j = await claimed(await batch(), BASE);
    expect(await nextNonce(j, from, 7n)).toBe(7n);
    const first = await attempt(j, BASE, { from, nonce: 7n, finalized: 7n });
    expect(await nextNonce(j, from, 0n)).toBe(8n);
    await event((await row(first))?.batch_id as string, BASE, "failed", { attempt_id: first });
    // A person's replacement on nonce 7 does not raise the next one.
    await q(
      `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
       select gen_random_uuid(), batch_id, chain, attempt + 1, from_address, '\\x02', $2, nonce, 'operator one'
         from receipt_anchor_attempts where id = $1`,
      [first, `0x${hex(32)}`],
    );
    expect(await nextNonce(j, from, 0n)).toBe(8n);
    expect(await nextNonce(j, evm(), 3n)).toBe(3n);
    const sepolia = await claimed(await batch(), SEPOLIA);
    expect(await nextNonce(sepolia, from, 0n)).toBe(0n);
    // A big nonce stays exact (bigint, never a JS number).
    expect(await nextNonce(j, from, 9_007_199_254_740_993n)).toBe(8n);
    // Refused: a Solana job, an upper-case or missing address, a negative or missing nonce.
    const sol = await claimed(await batch(), SOLANA);
    expect(await sqlstate(nextNonce(sol, from, 0n))).toBe("23514");
    expect(await sqlstate(nextNonce(j, from.toUpperCase().replace("0X", "0x"), 0n))).toBe("23514");
    expect(await sqlstate(nextNonce(j, from, -1n))).toBe("23514");
    expect(
      await sqlstate(
        queryRows(
          pgx.worker,
          sql`select anchor_next_nonce(${j.job}::uuid, ${j.token}::uuid, ${from}, null)`,
        ),
      ),
    ).toBe("23514");
  });

  it("record_anchor_attempt: the batch and chain of the job, attempt 1, made_by worker, unsent", async () => {
    const b = await batch();
    const j = await claimed(b, BASE);
    const from = evm();
    const id = await attempt(j, BASE, { from, nonce: 0n, finalized: 0n });
    expect(await row(id)).toEqual({
      batch_id: b,
      chain: BASE,
      attempt: 1,
      from_address: from,
      nonce: "0",
      made_by: "worker",
      sent_at: null,
      fee_paid: null,
    });
    const sol = await claimed(await batch(), SOLANA);
    const s = await attempt(sol, SOLANA, { from: b58(44) });
    expect((await row(s))?.made_by).toBe("worker");
    expect((await row(s))?.nonce).toBe(null);
    // Refused: a Solana attempt with a nonce, a Base attempt without one, no address.
    const sol2 = await claimed(await batch(), SOLANA);
    expect(await sqlstate(attempt(sol2, SOLANA, { from: b58(44), nonce: 0n, finalized: 0n }))).toBe("23514"); // prettier-ignore
    const base2 = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(base2, BASE, { from: evm(), nonce: null, finalized: 0n }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(attempt(base2, BASE, { from: evm(), nonce: 0n, finalized: null }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(attempt(base2, BASE, { from: null as unknown as string, nonce: 0n, finalized: 0n }))).toBe("23514"); // prettier-ignore
  });

  it("LRA01: one live attempt per (batch, chain); a new one after expired or failed, none after anchored", async () => {
    const b = await batch();
    const j = await claimed(b, SOLANA);
    const from = b58(44);
    const first = await attempt(j, SOLANA, { from });
    expect(await sqlstate(attempt(j, SOLANA, { from }))).toBe("LRA01");
    await event(b, SOLANA, "sent", { attempt_id: first });
    expect(await sqlstate(attempt(j, SOLANA, { from: b58(44) }))).toBe("LRA01");
    await event(b, SOLANA, "expired", { attempt_id: first });
    const second = await attempt(j, SOLANA, { from });
    expect((await row(second))?.attempt).toBe(2);
    await event(b, SOLANA, "anchored", { attempt_id: second });
    expect(await sqlstate(attempt(j, SOLANA, { from }))).toBe("LRA01");
    // Base: a reverted attempt (failed) allows a new one with the next nonce.
    const bb = await batch();
    const k = await claimed(bb, BASE);
    const addr = evm();
    const r1 = await attempt(k, BASE, { from: addr, nonce: 4n, finalized: 4n });
    expect(await sqlstate(attempt(k, BASE, { from: addr, nonce: 5n, finalized: 4n }))).toBe(
      "LRA01",
    );
    await event(bb, BASE, "failed", { attempt_id: r1 });
    expect((await row(await attempt(k, BASE, { from: addr, nonce: 5n, finalized: 5n })))?.attempt).toBe(2); // prettier-ignore
  });

  it("LRA02: on Base, an earlier attempt from the address on any batch blocks the next until it is final", async () => {
    const from = evm();
    const b1 = await batch();
    const j1 = await claimed(b1, BASE);
    const a1 = await attempt(j1, BASE, { from, nonce: 0n, finalized: 0n });
    const j2 = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(j2, BASE, { from, nonce: 1n, finalized: 0n }))).toBe("LRA02");
    // Another address, and Solana, are not held up.
    await attempt(j2, BASE, { from: evm(), nonce: 0n, finalized: 0n });
    await attempt(await claimed(await batch(), SOLANA), SOLANA, { from: b58(44) });
    await event(b1, BASE, "anchored", { attempt_id: a1 });
    const j3 = await claimed(await batch(), BASE);
    expect((await row(await attempt(j3, BASE, { from, nonce: 1n, finalized: 1n })))?.nonce).toBe("1"); // prettier-ignore
  });

  it("Base: `expired` is not final (a Base transaction can land while its nonce is unused)", async () => {
    const from = evm();
    const b1 = await batch();
    const j1 = await claimed(b1, BASE);
    const a1 = await attempt(j1, BASE, { from, nonce: 0n, finalized: 0n });
    const before = await nextNonce(await claimed(await batch(), BASE), from, 0n);
    await event(b1, BASE, "expired", { attempt_id: a1 });
    // LRA01 on its (batch, chain), LRA02 on its address, and the nonce does not move.
    expect(await sqlstate(attempt(await claimed(b1, BASE), BASE, { from: evm(), nonce: 0n, finalized: 0n }))).toBe("LRA01"); // prettier-ignore
    const j2 = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(j2, BASE, { from, nonce: 1n, finalized: 0n }))).toBe("LRA02");
    expect(await nextNonce(j2, from, 0n)).toBe(before);
    // On Solana an `expired` attempt is final: a new attempt on that (batch, chain) is accepted.
    const b2 = await batch();
    const s1 = await attempt(await claimed(b2, SOLANA), SOLANA, { from: b58(44) });
    await event(b2, SOLANA, "expired", { attempt_id: s1 });
    expect(await attempt(await claimed(b2, SOLANA), SOLANA, { from: b58(44) })).not.toBe("");
  });

  it("final: once a (batch, chain) is anchored, a person's replacement that did not land is final too", async () => {
    const from = evm();
    const b = await batch();
    const a1 = await attempt(await claimed(b, BASE), BASE, { from, nonce: 0n, finalized: 0n });
    await q(
      `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
       values (gen_random_uuid(), $1, $2, 2, $3, $4, $5, 0, 'an operator')`,
      [b, BASE, from, randomBytes(100), `0x${hex(32)}`],
    );
    await event(b, BASE, "anchored", { attempt_id: a1 });
    // The address is free: the replacement does not hold it.
    const next = await claimed(await batch(), BASE);
    expect((await row(await attempt(next, BASE, { from, nonce: 1n, finalized: 1n })))?.nonce).toBe("1"); // prettier-ignore
  });

  it("LRA03: an uncleared nonce_consumed of the address refuses its Base attempts until a person clears it", async () => {
    const from = evm();
    const b = await batch();
    await event(b, BASE, "failed", { reason: "nonce_consumed", from_address: from });
    const j = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(j, BASE, { from, nonce: 3n, finalized: 3n }))).toBe("LRA03");
    // Another address, or the same address on another chain, is not affected.
    await attempt(j, BASE, { from: evm(), nonce: 0n, finalized: 0n });
    await attempt(await claimed(await batch(), SEPOLIA), SEPOLIA, { from, nonce: 0n, finalized: 0n }); // prettier-ignore
    await event(b, BASE, "failed", { reason: "key_alert_cleared", from_address: from, made_by: "operator one" }); // prettier-ignore
    const k = await claimed(await batch(), BASE);
    await attempt(k, BASE, { from, nonce: 3n, finalized: 3n });
    // A new nonce_consumed after the clear opens the alert again.
    await event(b, BASE, "failed", { reason: "nonce_consumed", from_address: from });
    await event((await row(await attempt(await claimed(await batch(), BASE), BASE, { from: evm(), nonce: 0n, finalized: 0n })))?.batch_id as string, BASE, "pending"); // prettier-ignore
    const m = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(m, BASE, { from, nonce: 4n, finalized: 4n }))).toBe("LRA03");
  });

  it("LRA04 and LRA05: any nonce other than the next is stale; the nonce read at finalized above the next is a key alert; nothing is inserted", async () => {
    const from = evm();
    const j = await claimed(await batch(), BASE);
    // Nothing recorded: the next is the nonce read at finalized, so a nonce below or above it is stale.
    expect(await sqlstate(attempt(j, BASE, { from, nonce: 2n, finalized: 3n }))).toBe("LRA05");
    expect(await sqlstate(attempt(j, BASE, { from, nonce: 3n, finalized: 2n }))).toBe("LRA05");
    expect(await count(BASE, from)).toBe(0);
    const b = (await row(await attempt(j, BASE, { from, nonce: 2n, finalized: 2n })))?.batch_id as string; // prettier-ignore
    await event(b, BASE, "failed", { attempt_id: (await q<{ id: string }>("select id from receipt_anchor_attempts where from_address = $1", [from])).rows[0]?.id }); // prettier-ignore
    const k = await claimed(await batch(), BASE);
    // Recorded up to 2: the next is 3, whatever the chain says below it.
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 2n, finalized: 2n }))).toBe("LRA05");
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 4n, finalized: 3n }))).toBe("LRA05");
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 3n, finalized: 4n }))).toBe("LRA04");
    // A stale nonce with a fresher finalized read is stale, never a key alert.
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 2n, finalized: 4n }))).toBe("LRA05");
    expect(await count(BASE, from)).toBe(1);
    await attempt(k, BASE, { from, nonce: 3n, finalized: 3n });
    expect(await count(BASE, from)).toBe(2);
  });

  it("final: a person's key_alert_cleared naming an attempt is not an outcome; the attempt stays live", async () => {
    const from = evm();
    const b = await batch();
    const j = await claimed(b, BASE);
    const a1 = await attempt(j, BASE, { from, nonce: 0n, finalized: 0n });
    await event(b, BASE, "sent", { attempt_id: a1 });
    await event(b, BASE, "failed", { reason: "key_alert_cleared", from_address: from, attempt_id: a1, made_by: "operator one" }); // prettier-ignore
    expect(await sqlstate(attempt(j, BASE, { from, nonce: 1n, finalized: 0n }))).toBe("LRA01");
    const other = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(other, BASE, { from, nonce: 1n, finalized: 0n }))).toBe("LRA02");
    expect(await count(BASE, from)).toBe(1);
  });

  it("final: when a person's replacement on the nonce is included (reverted), the worker's attempt on that nonce is final too", async () => {
    const from = evm();
    const b = await batch();
    const j = await claimed(b, BASE);
    const a1 = await attempt(j, BASE, { from, nonce: 5n, finalized: 5n });
    await event(b, BASE, "sent", { attempt_id: a1 });
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
       values (gen_random_uuid(), $1, $2, 2, $3, $4, $5, 5, 'an operator') returning id`,
      [b, BASE, from, randomBytes(100), `0x${hex(32)}`],
    );
    await event(b, BASE, "failed", { attempt_id: r.rows[0]?.id });
    // Nonce 5 is used: the batch may send again on 6, and the address is free.
    const next = await attempt(j, BASE, { from, nonce: 6n, finalized: 6n });
    expect((await row(next))?.attempt).toBe(3);
    // Another address's attempt on the same nonce number decides nothing for this one.
    const other = evm();
    const b2 = await batch();
    const o1 = await attempt(await claimed(b2, BASE), BASE, { from: other, nonce: 6n, finalized: 6n }); // prettier-ignore
    const b3 = await batch();
    const t1 = await attempt(await claimed(b3, SEPOLIA), SEPOLIA, { from: other, nonce: 6n, finalized: 6n }); // prettier-ignore
    await event(b3, SEPOLIA, "failed", { attempt_id: t1 });
    expect(await sqlstate(attempt(await claimed(b2, BASE), BASE, { from: other, nonce: 7n, finalized: 6n }))).toBe("LRA01"); // prettier-ignore
    expect(o1).not.toBe("");
  });

  it("a key alert does not move the nonce: after a person's clear, a gap still refuses (LRA04); a false alarm sends again; a new address starts at its finalized nonce", async () => {
    const from = evm();
    const b = await batch();
    const j = await claimed(b, BASE);
    const a1 = await attempt(j, BASE, { from, nonce: 2n, finalized: 2n });
    await event(b, BASE, "anchored", { attempt_id: a1 });
    const k = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 3n, finalized: 4n }))).toBe("LRA04");
    const alert = await batch();
    await event(alert, BASE, "failed", { reason: "nonce_consumed", from_address: from });
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 3n, finalized: 3n }))).toBe("LRA03");
    await event(alert, BASE, "failed", { reason: "key_alert_cleared", from_address: from, made_by: "operator one" }); // prettier-ignore
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 3n, finalized: 4n }))).toBe("LRA04");
    expect(await sqlstate(attempt(k, BASE, { from, nonce: 4n, finalized: 4n }))).toBe("LRA05");
    expect(await nextNonce(k, from, 4n)).toBe(3n);
    // A false alarm: the chain's finalized nonce is back at the next one.
    expect((await row(await attempt(k, BASE, { from, nonce: 3n, finalized: 3n })))?.nonce).toBe("3"); // prettier-ignore
    // Recovery from a real gap is a new key: its first nonce is the one read at finalized.
    const fresh = evm();
    const m = await claimed(await batch(), BASE);
    expect(await nextNonce(m, fresh, 4n)).toBe(4n);
    expect((await row(await attempt(m, BASE, { from: fresh, nonce: 4n, finalized: 4n })))?.nonce).toBe("4"); // prettier-ignore
  });

  it("one batch on two chains: Solana anchored leaves the Base attempt live; Base numbers its attempts from 1", async () => {
    const b = await batch();
    const s1 = await attempt(await claimed(b, SOLANA), SOLANA, { from: b58(44) });
    const from = evm();
    const j = await claimed(b, BASE);
    const a1 = await attempt(j, BASE, { from, nonce: 0n, finalized: 0n });
    expect((await row(a1))?.attempt).toBe(1);
    await event(b, SOLANA, "anchored", { attempt_id: s1 });
    expect(await sqlstate(attempt(j, BASE, { from: evm(), nonce: 0n, finalized: 0n }))).toBe(
      "LRA01",
    );
    expect(await sqlstate(attempt(await claimed(await batch(), BASE), BASE, { from, nonce: 1n, finalized: 1n }))).toBe("LRA02"); // prettier-ignore
    // Base reverted: Base sends again, although the batch is anchored on Solana.
    await event(b, BASE, "failed", { attempt_id: a1 });
    expect((await row(await attempt(j, BASE, { from, nonce: 1n, finalized: 1n })))?.attempt).toBe(2); // prettier-ignore
  });

  it("LRA03: a clear for another address, or for the same address on another chain, leaves the alert open", async () => {
    const from = evm();
    const b = await batch();
    await event(b, BASE, "failed", { reason: "nonce_consumed", from_address: from });
    await event(b, BASE, "failed", { reason: "key_alert_cleared", from_address: evm(), made_by: "operator one" }); // prettier-ignore
    await event(await batch(), SEPOLIA, "failed", { reason: "key_alert_cleared", from_address: from, made_by: "operator one" }); // prettier-ignore
    const j = await claimed(await batch(), BASE);
    expect(await sqlstate(attempt(j, BASE, { from, nonce: 0n, finalized: 0n }))).toBe("LRA03");
  });

  it("two workers racing on one (batch, chain) from two addresses: the second waits on the batch lock, then is refused (LRA01)", async () => {
    const b = await batch();
    const j1 = await claimed(b, BASE);
    const j2 = await claimed(b, BASE);
    const call = (c: pg.PoolClient, j: { job: string; token: string }) =>
      c.query(`select record_anchor_attempt($1, $2, $3, $4, $5, 0, 0, null, null)`, [
        j.job,
        j.token,
        evm(),
        randomBytes(120),
        `0x${hex(32)}`,
      ]);
    const c1 = await pgx.adminPool.connect();
    const c2 = await pgx.adminPool.connect();
    try {
      for (const c of [c1, c2]) await c.query("begin; set local role levyrail_worker");
      await call(c1, j1);
      const second = call(c2, j2).then(
        () => "recorded",
        (e: unknown) => (e as { code?: string }).code ?? "error",
      );
      await new Promise((r) => setTimeout(r, 300));
      await c1.query("commit");
      expect(await second).toBe("LRA01");
      await c2.query("rollback");
    } finally {
      for (const c of [c1, c2]) {
        await c.query("rollback").catch(() => undefined);
        c.release();
      }
    }
    const n = await q<{ n: number }>(
      "select count(*)::int as n from receipt_anchor_attempts where batch_id = $1",
      [b],
    );
    expect(n.rows[0]?.n).toBe(1);
  });

  it("two workers racing on one address: the second waits on the address lock, then is refused (LRA02)", async () => {
    const from = evm();
    const j1 = await claimed(await batch(), BASE);
    const j2 = await claimed(await batch(), BASE);
    const call = (c: pg.PoolClient, j: { job: string; token: string }) =>
      c.query(`select record_anchor_attempt($1, $2, $3, $4, $5, 0, 0, null, null)`, [
        j.job,
        j.token,
        from,
        randomBytes(120),
        `0x${hex(32)}`,
      ]);
    const c1 = await pgx.adminPool.connect();
    const c2 = await pgx.adminPool.connect();
    try {
      for (const c of [c1, c2]) await c.query("begin; set local role levyrail_worker");
      await call(c1, j1);
      // The second runs while the first has not committed: it must wait, not read around it.
      const second = call(c2, j2).then(
        () => "recorded",
        (e: unknown) => (e as { code?: string }).code ?? "error",
      );
      await new Promise((r) => setTimeout(r, 300));
      const waiting = await q<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
          where wait_event_type = 'Lock' and query like '%record_anchor_attempt%'`,
      );
      expect(waiting.rows[0]?.n).toBe(1);
      await c1.query("commit");
      expect(await second).toBe("LRA02");
      await c2.query("rollback");
    } finally {
      for (const c of [c1, c2]) {
        await c.query("rollback").catch(() => undefined);
        c.release();
      }
    }
    expect(await count(BASE, from)).toBe(1);
  });
});

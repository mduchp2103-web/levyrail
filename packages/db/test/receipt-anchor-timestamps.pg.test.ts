// REAL POSTGRES: migration 0164 (ADR-035 §4, PR 2 of §10, first part): the timestamp of a batch's
// root. The attempts table, its state events, the anchor_timestamp job kind, and the worker's two
// owner functions: record_anchor_timestamp_attempt (before the call) and settle_anchor_timestamp
// (after the worker's checks of §3.3). The tables are global and hold no tenant data; the tenant
// cases check that an org's context (A and B) gives the API role nothing. Batches and jobs, which
// these functions do not write, are written here as the tables' owner.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PUBLIC = ["record_anchor_timestamp_attempt(uuid, uuid, bytea)",
  "settle_anchor_timestamp(uuid, uuid, integer, text, text, bytea, timestamp with time zone, text)"]; // prettier-ignore
const INTERNAL = ["anchor_timestamp_claim(uuid, uuid)", "receipt_anchor_timestamp_guard()"];
const ROLES = ["levyrail_app", "levyrail_auth", "levyrail_ops", "levyrail_worker"];
const TABLES = ["receipt_anchor_timestamps", "receipt_anchor_timestamp_events"];
const REJECTED = ["tsa_refused", "malformed_token", "imprint_mismatch", "nonce_mismatch",
  "policy_mismatch", "time_out_of_range", "no_signed_attributes", "bad_content_type", "weak_digest",
  "digest_mismatch", "signer_cert_mismatch", "bad_signature", "bad_eku", "untrusted_tsa"]; // prettier-ignore
const TSA = "CN=Example Qualified TSA 01,O=Example,C=EU";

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

type Claim = { job: string; token: string };
type Settle = {
  outcome: string | null;
  reason?: string | null;
  token?: Buffer | null;
  genTime?: string | null;
  tsa?: string | null;
};

describePg("receipt anchor timestamps (0164, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs = {} as Record<"A" | "B", string>;
  let day = 0;

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** A batch whose built_at is `builtAt` (set as the owner, triggers off), or the database's. */
  const batch = async (builtAt?: string) => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
      [new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10), cut, randomBytes(32)],
    );
    const id = r.rows[0]?.id ?? "";
    if (builtAt !== undefined) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await c.query("update receipt_anchor_batches set built_at = $2 where id = $1", [id, builtAt]); // prettier-ignore
        await c.query("commit");
      } finally {
        c.release();
      }
    }
    return id;
  };
  /** A claimed job of `kind` on the batch (no chain for a timestamp job), with its token. */
  const claimed = async (b: string, kind = "anchor_timestamp"): Promise<Claim> => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), $1, $2, $3, 'claimed', now(), now() + interval '10 minutes', $4, 1)
       returning id`,
      [kind, b, kind === "anchor_timestamp" ? null : "eip155:8453", token],
    );
    return { job: r.rows[0]?.id ?? "", token };
  };
  const attempt = (j: Claim, nonce: Buffer = randomBytes(8)) =>
    queryRows<{ n: number }>(
      pgx.worker,
      sql`select record_anchor_timestamp_attempt(${j.job}::uuid, ${j.token}::uuid, ${nonce}) as n`,
    ).then((r) => r[0]?.n);
  const settle = (j: Claim, n: number, s: Settle) =>
    queryRows<{ state: string }>(
      pgx.worker,
      sql`select settle_anchor_timestamp(${j.job}::uuid, ${j.token}::uuid, ${n}::integer,
            ${s.outcome}, ${s.reason ?? null}, ${s.token ?? null}::bytea,
            ${s.genTime ?? null}::timestamptz, ${s.tsa ?? null}) as state`,
    ).then((r) => r[0]?.state);
  /** sha256 of batch `b`'s root, read as the owner: the imprint a token for `b` holds (§3.3 3). */
  const imprint = async (b: string): Promise<Buffer> => {
    const r = await q<{ i: Buffer }>("select sha256(root) as i from receipt_anchor_batches where id = $1", [b]); // prettier-ignore
    const i = r.rows[0]?.i;
    if (i === undefined) throw new Error(`no batch ${b}`);
    return i;
  };
  /**
   * A stamped settle for batch `b`: a `size`-byte token holding `b`'s imprint, and a gen_time a
   * minute from now (after any batch built so far, inside the 10-minute window of §3.3 6).
   */
  const STAMPED = async (b: string, size = 600): Promise<Settle> => {
    const token = randomBytes(size);
    if (size >= 32) (await imprint(b)).copy(token, Math.min(100, size - 32));
    return { outcome: "stamped", token, genTime: new Date(Date.now() + 60_000).toISOString(), tsa: TSA }; // prettier-ignore
  };
  /** Batch `b`'s attempts recorded at `at` (the owner, triggers off): a past gen_time in its window. */
  const requestedAt = async (b: string, at: string) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query("update receipt_anchor_timestamps set requested_at = $2 where batch_id = $1", [b, at]); // prettier-ignore
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  const rows = async (b: string) =>
    (
      await q<Record<string, unknown>>(
        `select attempt, outcome, reason, made_by, octet_length(nonce) as nonce_len,
                token_sha256 = sha256(token) as sha_ok, requested_at is not null as requested
           from receipt_anchor_timestamps where batch_id = $1 order by attempt`,
        [b],
      )
    ).rows;
  const events = async (b: string) =>
    (
      await q<{ seq: number; state: string; attempt: number; made_by: string }>(
        "select seq, state, attempt, made_by from receipt_anchor_timestamp_events where batch_id = $1 order by seq",
        [b],
      )
    ).rows.map((e) => [e.seq, e.state, e.attempt, e.made_by]);
  const jobs = async (b: string) =>
    (
      await q<{ status: string; mins: number }>(
        `select status, round(extract(epoch from run_after - clock_timestamp()) / 60)::int as mins
           from receipt_anchor_jobs where batch_id = $1 and kind = 'anchor_timestamp' order by created_at`,
        [b],
      )
    ).rows.map((r) => [r.status, r.status === "queued" ? Math.max(r.mins, 0) : null]);
  /** record_anchor_timestamp_manual (0165) as `role` (levyrail_ops by default): the new job's id. */
  const manual = (b: string | null, role = "levyrail_ops") =>
    pgx.admin
      .transaction(async (tx) => {
        await tx.execute(sql.raw(`set local role ${role}`));
        return queryRows<{ id: string }>(tx, sql`select record_anchor_timestamp_manual(${b}::uuid)::text as id`); // prettier-ignore
      })
      .then((r) => r[0]?.id ?? "");
  /** The SQLSTATE and DETAIL of a refused call. */
  const refusal = async (p: Promise<unknown>): Promise<[string, string | null]> => {
    try {
      await p;
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const { code, detail } = e as { code?: unknown; detail?: unknown };
        if (typeof code === "string") return [code, typeof detail === "string" ? detail : null];
      }
      throw err;
    }
    throw new Error("the call succeeded");
  };
  /** Five attempts of the current series settled unknown: the batch's latest event is failed. */
  const fail5 = async (b: string, j: Claim): Promise<void> => {
    for (let n = 1; n <= 5; n++) {
      const a = await attempt(j);
      if (a === undefined) throw new Error("no attempt");
      expect(await settle(j, a, { outcome: "unknown", reason: "network" })).toBe(n < 5 ? "pending" : "failed"); // prettier-ignore
      if (n < 5) j = await reclaim(j);
    }
    expect((await events(b)).at(-1)?.[1]).toBe("failed");
  };
  /** The job back as claimed with a new token, as claim_anchor_jobs would hand it out. */
  const reclaim = async (j: Claim): Promise<Claim> => {
    const token = randomUUID();
    await q(
      `update receipt_anchor_jobs set status = 'claimed', run_after = now(), claim_token = $2,
              lease_until = now() + interval '10 minutes', claims = claims + 1 where id = $1`,
      [j.job, token],
    );
    return { job: j.job, token };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) orgs[k] = await createOrg(pgx.admin, k);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("grants: only levyrail_worker executes the two functions; the helpers and the tables are nobody's", async () => {
    const fns = (
      await q<{ fn: string; role: string; ok: boolean }>(
        `select f as fn, r as role, has_function_privilege(r, f, 'EXECUTE') as ok
           from unnest($1::text[]) f, unnest($2::text[]) r`,
        [[...PUBLIC, ...INTERNAL], ROLES],
      )
    ).rows;
    for (const r of fns)
      expect([r.fn, r.role, r.ok]).toEqual([r.fn, r.role, r.role === "levyrail_worker" && PUBLIC.includes(r.fn)]); // prettier-ignore
    const defs = await q<{ name: string; definer: boolean; config: string[] | null; pub: number }>(
      `select p.proname as name, p.prosecdef as definer, p.proconfig as config,
              (select count(*)::int from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                where a.grantee = 0) as pub
         from pg_proc p where p.oid = any($1::regprocedure[]) order by 1`,
      [[...PUBLIC, ...INTERNAL]],
    );
    expect(defs.rows.length).toBe(4);
    for (const d of defs.rows) {
      expect(d.definer).toBe(["record_anchor_timestamp_attempt", "settle_anchor_timestamp"].includes(d.name)); // prettier-ignore
      expect(d.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      expect(d.pub).toBe(0);
    }
    const tables = await q<{ t: string; rls: boolean; policies: number; any: boolean }>(
      `select c.relname as t, c.relrowsecurity as rls,
              (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies,
              exists (select 1 from unnest($2::text[]) r, unnest(array['SELECT', 'INSERT', 'UPDATE',
                        'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
                       where has_table_privilege(r, c.oid, p)) as any
         from pg_class c where c.relname = any($1::text[]) and c.relnamespace = 'public'::regnamespace
        order by 1`,
      [TABLES, ROLES],
    );
    expect(tables.rows).toEqual([
      { t: "receipt_anchor_timestamp_events", rls: true, policies: 0, any: false },
      { t: "receipt_anchor_timestamps", rls: true, policies: 0, any: false },
    ]);
  });

  it("no tenant data: neither table has an org, a person or free text but the authority's subject", async () => {
    const cols = await q<{ t: string; c: string }>(
      `select table_name as t, string_agg(column_name::text, ',' order by ordinal_position) as c
         from information_schema.columns where table_name = any($1::text[]) group by 1 order by 1`,
      [TABLES],
    );
    expect(cols.rows).toEqual([
      {
        t: "receipt_anchor_timestamp_events",
        c: "id,batch_id,seq,state,attempt,made_by,recorded_at",
      },
      { t: "receipt_anchor_timestamps", c: "id,batch_id,attempt,nonce,job_id,requested_at,outcome,reason,token,token_sha256,gen_time,tsa,made_by" }, // prettier-ignore
    ]);
    // made_by is a closed code, never a person.
    const b = await batch();
    for (const made of ["an operator", "Worker", "ops "])
      await expectDbError(
        q(`insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, made_by)
           values (gen_random_uuid(), $1, 1, $2, (select build_job_id from receipt_anchor_batches where id = $1), $3)`, [b, randomBytes(8), made]), // prettier-ignore
        /receipt_anchor_timestamps_made_by_known/,
      );
  });

  it("by trying: the API role, in org A's or B's context or none, calls neither function and reads neither table", async () => {
    const b = await batch();
    const j = await claimed(b);
    for (const ctx of [orgs.A, orgs.B, null]) {
      const run = (query: ReturnType<typeof sql>) =>
        ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query));
      await expectDbError(run(sql`select record_anchor_timestamp_attempt(${j.job}::uuid, ${j.token}::uuid, ${randomBytes(8)})`), /permission denied/); // prettier-ignore
      await expectDbError(run(sql`select settle_anchor_timestamp(${j.job}::uuid, ${j.token}::uuid, 1, 'unknown', 'timeout', null, null, null)`), /permission denied/); // prettier-ignore
      for (const t of TABLES)
        await expectDbError(run(sql.raw(`select * from ${t}`)), /permission denied/);
    }
    for (const t of TABLES) {
      await expectDbError(pgx.worker.execute(sql.raw(`select * from ${t}`)), /permission denied/);
      await expectDbError(pgx.worker.execute(sql.raw(`delete from ${t}`)), /permission denied/);
    }
    expect(await rows(b)).toEqual([]);
  });

  it("a live claim of an anchor_timestamp job only: another kind, a wrong or ended token are refused", async () => {
    const b = await batch();
    const send = await claimed(b, "anchor_send");
    expect(await sqlstate(attempt(send))).toBe("23514");
    const j = await claimed(b);
    expect(await sqlstate(attempt({ ...j, token: randomUUID() }))).toBe("55P03");
    expect(await attempt(j)).toBe(1);
    expect(await sqlstate(settle(send, 1, { outcome: "unknown", reason: "timeout" }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(settle({ ...j, token: randomUUID() }, 1, { outcome: "unknown", reason: "timeout" }))).toBe("55P03"); // prettier-ignore
    await q("update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1", [j.job]); // prettier-ignore
    expect(await sqlstate(settle(j, 1, { outcome: "unknown", reason: "timeout" }))).toBe("55P03");
    expect(await sqlstate(attempt(j))).toBe("55P03");
    expect(await rows(b)).toEqual([
      { attempt: 1, outcome: null, reason: null, made_by: "worker", nonce_len: 8, sha_ok: null, requested: true }, // prettier-ignore
    ]);
  });

  it("the attempt: recorded before the call, numbered, a fresh 8-byte nonce; refused while the last one is open", async () => {
    const b = await batch();
    const j = await claimed(b);
    for (const nonce of [randomBytes(7), randomBytes(9), Buffer.alloc(0)]) {
      expect(await sqlstate(attempt(j, nonce))).toBe("23514");
      await expectDbError(attempt(j, nonce), /the nonce is 8 bytes/);
    }
    expect(await sqlstate(queryRows(pgx.worker, sql`select record_anchor_timestamp_attempt(${j.job}::uuid, ${j.token}::uuid, null)`))).toBe("23514"); // prettier-ignore
    const nonce = randomBytes(8);
    expect(await attempt(j, nonce)).toBe(1);
    // The request's outcome is not known yet: no second request until it is settled.
    expect(await sqlstate(attempt(j))).toBe("LRA09");
    expect(await settle(j, 1, { outcome: "unknown", reason: "network" })).toBe("pending");
    const again = await reclaim(j);
    // The same nonce again is refused: a new request has a new nonce.
    expect(await sqlstate(attempt(again, nonce))).toBe("23505");
    expect(await attempt(again)).toBe(2);
    // The time is the database's, whatever is passed.
    const [t] = (
      await q<{ ok: boolean }>(
        "select bool_and(requested_at <= clock_timestamp() and requested_at > clock_timestamp() - interval '1 minute') as ok from receipt_anchor_timestamps where batch_id = $1",
        [b],
      )
    ).rows;
    expect(t?.ok).toBe(true);
  });

  it("stamped: the token's hash computed here, the job done, the state event written; nothing follows", async () => {
    const b = await batch();
    const j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    const s = await STAMPED(b, 1200);
    const token = s.token as Buffer;
    expect(await settle(j, 1, s)).toBe("stamped");
    const [r] = (
      await q<{ sha: Buffer; tsa: string }>(
        "select token_sha256 as sha, tsa from receipt_anchor_timestamps where batch_id = $1",
        [b],
      )
    ).rows;
    expect(r?.sha.toString("hex")).toBe(
      (await q<{ h: string }>("select encode(sha256($1), 'hex') as h", [token])).rows[0]?.h,
    );
    expect(r?.tsa).toBe(TSA);
    expect(await events(b)).toEqual([[1, "stamped", 1, "worker"]]);
    expect(await jobs(b)).toEqual([["done", null]]);
    // Later attempts are refused, whatever job asks.
    const later = await claimed(b);
    expect(await sqlstate(attempt(later))).toBe("LRA08");
    // At most one stamped row per batch, even for the owner.
    await q(
      "insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, made_by) values (gen_random_uuid(), $1, 2, $2, (select build_job_id from receipt_anchor_batches where id = $1), 'worker')",
      [b, randomBytes(8)],
    );
    await expectDbError(
      q(
        `update receipt_anchor_timestamps set outcome = 'stamped', token = $2, token_sha256 = sha256($2),
                gen_time = now(), tsa = 'CN=x' where batch_id = $1 and attempt = 2`,
        [b, randomBytes(10)],
      ),
      /receipt_anchor_timestamps_one_stamped/,
    );
  });

  it("settle once: a second settle is refused; no other column changes; no delete or truncate", async () => {
    const b = await batch();
    const j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    expect(await settle(j, 1, { outcome: "rejected", reason: "nonce_mismatch" })).toBe("pending");
    const again = await reclaim(j);
    expect(await sqlstate(settle(again, 1, { outcome: "unknown", reason: "timeout" }))).toBe("23514"); // prettier-ignore
    expect(await sqlstate(settle(again, 2, { outcome: "unknown", reason: "timeout" }))).toBe("23514"); // prettier-ignore
    // The owner itself cannot change a settled value, nor any other column.
    for (const set of [
      "outcome = 'unknown', reason = 'timeout'",
      "reason = 'bad_eku'",
      "attempt = 7",
      "nonce = '\\x0102030405060708'::bytea",
      "requested_at = now() - interval '1 day'",
      "made_by = 'ops'",
    ])
      await expectDbError(
        q(`update receipt_anchor_timestamps set ${set} where batch_id = $1`, [b]),
        /set once|append-only/,
      );
    expect(await attempt(again)).toBe(2);
    // An open attempt: its other columns stay as they are while it is settled by the owner.
    await expectDbError(
      q("update receipt_anchor_timestamps set outcome = 'unknown', reason = 'timeout', made_by = 'ops' where batch_id = $1 and attempt = 2", [b]), // prettier-ignore
      /set once/,
    );
    for (const t of TABLES)
      await expectDbError(q(`delete from ${t} where batch_id = $1`, [b]), /append-only/);
    // The no_truncate triggers: the events alone, and both tables together.
    await expectDbError(q("truncate receipt_anchor_timestamp_events"), /table receipt_anchor_timestamp_events is append-only: TRUNCATE/); // prettier-ignore
    await expectDbError(q(`truncate ${TABLES.join(", ")}`), /table receipt_anchor_timestamp(s|_events) is append-only: TRUNCATE/); // prettier-ignore
    // Alone, the attempts are always refused by the events' foreign key, which PostgreSQL checks
    // before any TRUNCATE trigger runs; the trigger is reached only with both tables (above).
    await expectDbError(q("truncate receipt_anchor_timestamps"), /referenced in a foreign key/);
    await expectDbError(q("update receipt_anchor_timestamp_events set state = 'failed' where batch_id = $1", [b]), /append-only/); // prettier-ignore
    // An attempt is inserted unsettled.
    await expectDbError(
      q(
        "insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, outcome, reason, made_by) values (gen_random_uuid(), $1, 3, $2, (select build_job_id from receipt_anchor_batches where id = $1), 'unknown', 'timeout', 'worker')",
        [b, randomBytes(8)],
      ),
      /recorded before it is settled/,
    );
  });

  it("closed sets: the outcome, the reasons of §3.3 for rejected, timeout and network for unknown; nothing else", async () => {
    const b = await batch();
    let j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    const bad: Settle[] = [
      { outcome: null },
      { outcome: "granted" },
      { outcome: "failed", reason: "timeout" },
      { outcome: "rejected" },
      { outcome: "rejected", reason: "timeout" },
      { outcome: "rejected", reason: "revoked" },
      { outcome: "rejected", reason: "TSA_REFUSED" },
      { outcome: "unknown" },
      { outcome: "unknown", reason: "tsa_refused" },
      { outcome: "unknown", reason: "dns" },
      { ...(await STAMPED(b)), reason: "timeout" },
      { ...(await STAMPED(b)), token: null },
      { ...(await STAMPED(b)), genTime: null },
      { ...(await STAMPED(b)), tsa: null },
      { outcome: "rejected", reason: "bad_eku", token: randomBytes(10) },
      { outcome: "rejected", reason: "bad_eku", tsa: TSA },
      { outcome: "unknown", reason: "timeout", genTime: new Date().toISOString() },
    ];
    for (const s of bad) {
      expect([s, await sqlstate(settle(j, 1, s))]).toEqual([s, "23514"]);
      await expectDbError(settle(j, 1, s), /not an outcome with these values/);
    }
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: null }]);
    // Every closed reason is accepted; each a new series of attempts on its own batch.
    for (const reason of [...REJECTED, "timeout", "network"]) {
      const c = await batch();
      j = await claimed(c);
      expect(await attempt(j)).toBe(1);
      const outcome = reason === "timeout" || reason === "network" ? "unknown" : "rejected";
      expect(await settle(j, 1, { outcome, reason })).toBe("pending");
      expect((await rows(c))[0]).toMatchObject({ outcome, reason });
    }
    // The table checks the same, whatever writes it.
    const id = (
      await q<{ id: string }>(
        "insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, made_by) values (gen_random_uuid(), $1, 9, $2, (select build_job_id from receipt_anchor_batches where id = $1), 'worker') returning id",
        [b, randomBytes(8)],
      )
    ).rows[0]?.id;
    for (const [set, name] of [
      ["outcome = 'granted'", "outcome_known"],
      ["outcome = 'rejected', reason = 'timeout'", "reason_known"],
      ["outcome = 'unknown', reason = 'bad_eku'", "reason_known"],
      ["outcome = 'stamped', token = '\\x01', token_sha256 = sha256('\\x02'), gen_time = now(), tsa = 'CN=x'", "token_sha256"], // prettier-ignore
      ["outcome = 'stamped', token = '\\x01', token_sha256 = sha256('\\x01'), tsa = 'CN=x'", "settled"], // prettier-ignore
      ["outcome = 'rejected', reason = 'bad_eku', tsa = 'CN=x'", "settled"],
      ["outcome = 'stamped', token = '\\x', token_sha256 = sha256('\\x'), gen_time = now(), tsa = 'CN=x'", "token_size"], // prettier-ignore
      ["outcome = 'stamped', token = decode(repeat('00', 16385), 'hex'), token_sha256 = sha256(decode(repeat('00', 16385), 'hex')), gen_time = now(), tsa = 'CN=x'", "token_size"], // prettier-ignore
      ["outcome = 'stamped', token = '\\x01', token_sha256 = sha256('\\x01'), gen_time = now(), tsa = repeat('A', 257)", "tsa"], // prettier-ignore
      ["outcome = 'stamped', token = '\\x01', token_sha256 = sha256('\\x01'), gen_time = now(), tsa = E'CN=a\\nb'", "tsa"], // prettier-ignore
      ["outcome = 'stamped', token = '\\x01', token_sha256 = sha256('\\x01'), gen_time = now(), tsa = 'CN=Exämple'", "tsa"], // prettier-ignore
    ])
      await expectDbError(
        q(`update receipt_anchor_timestamps set ${set} where id = $1`, [id]),
        new RegExp(`receipt_anchor_timestamps_${name}`),
      );
  });

  it("the token is 1 byte to 16 KiB; tsa is 1 to 256 printable ASCII characters", async () => {
    /** A settle of a new batch's first attempt with `s`, a stamped settle for that batch. */
    const ok = async (size: number, change: Partial<Settle> = {}) => {
      const b = await batch();
      const j = await claimed(b);
      expect(await attempt(j)).toBe(1);
      return settle(j, 1, { ...(await STAMPED(b, size)), ...change });
    };
    expect(await ok(16384)).toBe("stamped");
    expect(await ok(600, { tsa: `${"A".repeat(250)} ~!\\2C` })).toBe("stamped");
    for (const [size, change] of [
      [16385, {}],
      [0, {}],
      [600, { tsa: "A".repeat(257) }],
      [600, { tsa: "" }],
      [600, { tsa: "CN=Example\nTSA" }],
      [600, { tsa: "CN=Example\u001b" }],
      [600, { tsa: "CN=Exämple" }],
      [600, { tsa: "CN=Example\u007f" }],
    ] as const)
      await expectDbError(ok(size, change), /not an outcome with these values/);
    // The table checks the nonce too, whatever writes it.
    await expectDbError(
      q("insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, made_by) values (gen_random_uuid(), $1, 1, $2, (select build_job_id from receipt_anchor_batches where id = $1), 'worker')", [await batch(), randomBytes(7)]), // prettier-ignore
      /receipt_anchor_timestamps_nonce/,
    );
  });

  it("the writers' guard: only the owner inserts, settles or deletes, whatever grants or BYPASSRLS another role is given", async () => {
    const b = await batch();
    const j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    for (const [table, values] of [
      ["receipt_anchor_timestamps", `(id, batch_id, attempt, nonce, job_id, made_by) values (gen_random_uuid(), '${b}', 2, '\\x0102030405060708', '${j.job}', 'worker')`], // prettier-ignore
      ["receipt_anchor_timestamp_events", `(id, batch_id, seq, state, attempt, made_by) values (gen_random_uuid(), '${b}', 1, 'pending', 1, 'worker')`], // prettier-ignore
    ] as const) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query(`grant insert on ${table} to levyrail_worker`);
        await c.query("set local role levyrail_worker");
        await expectDbError(c.query(`insert into ${table} ${values}`), /owner functions only/);
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
    for (const stmt of [
      "update receipt_anchor_timestamps set outcome = 'unknown', reason = 'timeout' where batch_id = $1",
      "delete from receipt_anchor_timestamps where batch_id = $1",
    ]) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        // A role that RLS does not stop (no policy exists, so only BYPASSRLS reaches a row).
        await c.query("create role anchor_timestamp_probe nologin bypassrls");
        await c.query("grant select, update, delete on receipt_anchor_timestamps to anchor_timestamp_probe"); // prettier-ignore
        await c.query("set local role anchor_timestamp_probe");
        await expectDbError(c.query(stmt, [b]), /owner functions only/);
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: null }]);
    // The owner's own insert takes the database's time, whatever it passes.
    await q(
      "insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, requested_at, made_by) values (gen_random_uuid(), $1, 2, $2, (select build_job_id from receipt_anchor_batches where id = $1), '2000-01-01', 'worker')", // prettier-ignore
      [b, randomBytes(8)],
    );
    await q(
      "insert into receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by, recorded_at) values (gen_random_uuid(), $1, 1, 'pending', 2, 'worker', '2000-01-01')", // prettier-ignore
      [b],
    );
    const times = await q<{ ok: boolean }>(
      `select (select requested_at from receipt_anchor_timestamps where batch_id = $1 and attempt = 2) > now() - interval '1 minute'
          and (select recorded_at from receipt_anchor_timestamp_events where batch_id = $1) > now() - interval '1 minute' as ok`,
      [b],
    );
    expect(times.rows[0]?.ok).toBe(true);
  });

  it("bad input with an early gen_time is bad input (23514), never LRA14: only a well-formed stamped settle can be the TSA's time_out_of_range", async () => {
    const early = "2026-12-23T00:00:00Z";
    const bad: Record<string, unknown>[] = [
      { tsa: "x".repeat(257) }, // too long
      { tsa: "CN=\u00e9" }, // not printable ASCII
      { token: Buffer.alloc(0) }, // empty token
      { token: Buffer.alloc(16385) }, // too large
    ];
    for (const change of bad) {
      const b = await batch("2026-12-24T00:16:30Z");
      const j = await claimed(b);
      expect(await attempt(j)).toBe(1);
      await requestedAt(b, "2026-12-24T00:16:30Z");
      const got = await sqlstate(
        settle(j, 1, { ...(await STAMPED(b)), genTime: early, ...change }),
      );
      expect([Object.keys(change)[0], got]).toEqual([Object.keys(change)[0], "23514"]);
      expect(await rows(b)).toMatchObject([{ outcome: null }]);
    }
    // The same early gen_time, well formed: LRA14.
    const b = await batch("2026-12-24T00:16:30Z");
    const j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    await requestedAt(b, "2026-12-24T00:16:30Z");
    expect(await sqlstate(settle(j, 1, { ...(await STAMPED(b)), genTime: early }))).toBe("LRA14");
  });

  it("gen_time against built_at (§3.3 6): to the second without a fraction, exactly with one", async () => {
    const built = "2026-12-24T00:16:30.400Z";
    const cases: [string, string][] = [
      ["2026-12-24T00:16:29.000Z", "LRA14"], // the second before, no fraction
      ["2026-12-24T00:16:30.000Z", "stamped"], // the same second, no fraction
      ["2026-12-24T00:16:30.000001Z", "LRA14"], // the same second, a fraction, before built_at
      ["2026-12-24T00:16:30.399999Z", "LRA14"],
      ["2026-12-24T00:16:30.400Z", "stamped"], // exactly built_at
      ["2026-12-24T00:16:30.401Z", "stamped"],
      ["2026-12-24T00:16:31.000Z", "stamped"],
      ["2026-12-23T23:59:59.999Z", "LRA14"],
    ];
    for (const [genTime, want] of cases) {
      const b = await batch(built);
      const j = await claimed(b);
      expect(await attempt(j)).toBe(1);
      // Recorded when the batch was built: only built_at bounds these gen_times.
      await requestedAt(b, built);
      const call = settle(j, 1, { ...(await STAMPED(b)), genTime });
      const got = want === "stamped" ? await call : await sqlstate(call);
      expect([genTime, got]).toEqual([genTime, want]);
      if (want !== "stamped") expect(await rows(b)).toMatchObject([{ outcome: null }]);
    }
    // A built_at on a whole second: the second before is refused, the same second passes.
    for (const [genTime, want] of [
      ["2026-12-24T00:16:29Z", "LRA14"],
      ["2026-12-24T00:16:30Z", "stamped"],
    ] as const) {
      // prettier-ignore
      const b = await batch("2026-12-24T00:16:30Z");
      const j = await claimed(b);
      expect(await attempt(j)).toBe(1);
      await requestedAt(b, "2026-12-24T00:16:30Z");
      const call = settle(j, 1, { ...(await STAMPED(b)), genTime });
      expect([genTime, want === "stamped" ? await call : await sqlstate(call)]).toEqual([genTime, want]); // prettier-ignore
    }
    // Not finite: refused by the function, and by the table whatever writes it.
    for (const genTime of ["infinity", "-infinity"]) {
      const b = await batch();
      const j = await claimed(b);
      expect(await attempt(j)).toBe(1);
      await expectDbError(settle(j, 1, { ...(await STAMPED(b)), genTime }), /not an outcome with these values/); // prettier-ignore
      await expectDbError(
        q("update receipt_anchor_timestamps set outcome = 'stamped', token = '\\x01', token_sha256 = sha256('\\x01'), gen_time = $2, tsa = 'CN=x' where batch_id = $1", [b, genTime]), // prettier-ignore
        /receipt_anchor_timestamps_gen_time/,
      );
    }
  });

  it("an open attempt is named in LRA09's DETAIL (attempt=N)", async () => {
    const b = await batch();
    const j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    await settle(j, 1, { outcome: "unknown", reason: "timeout" });
    const again = await reclaim(j);
    expect(await attempt(again)).toBe(2);
    let detail: unknown;
    try {
      await attempt(again);
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause)
        detail ??= (e as { detail?: unknown }).detail;
    }
    expect(detail).toBe("attempt=2");
  });

  it("only the recording job settles freely; another job of the batch only unknown/timeout after 60 s (LRA11)", async () => {
    const b = await batch();
    const j1 = await claimed(b);
    expect(await attempt(j1)).toBe(1);
    const j2 = await claimed(b);
    for (const s of [{ outcome: "unknown", reason: "timeout" }, await STAMPED(b)])
      expect(await sqlstate(settle(j2, 1, s))).toBe("LRA11");
    // Older than 60 s (the owner, triggers off, ages it).
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query("update receipt_anchor_timestamps set requested_at = now() - interval '61 seconds' where batch_id = $1", [b]); // prettier-ignore
      await c.query("commit");
    } finally {
      c.release();
    }
    for (const s of [
      await STAMPED(b),
      { outcome: "rejected", reason: "bad_eku" },
      { outcome: "unknown", reason: "network" },
    ])
      // prettier-ignore
      expect(await sqlstate(settle(j2, 1, s))).toBe("LRA11");
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: null }]);
    expect(await settle(j2, 1, { outcome: "unknown", reason: "timeout" })).toBe("pending");
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: "unknown", reason: "timeout" }]);
    // The recording job, at any age, settles with any outcome.
    const b3 = await batch();
    const j3 = await claimed(b3);
    expect(await attempt(j3)).toBe(1);
    expect(await settle(j3, 1, await STAMPED(b3))).toBe("stamped");
    // The attempt's job never changes.
    await expectDbError(q("update receipt_anchor_timestamps set job_id = $2 where batch_id = $1", [b, j2.job]), /append-only|set once/); // prettier-ignore
  });

  it("two jobs of one batch record at once: the second waits and is refused as open (LRA09), never a duplicate (23505)", async () => {
    const b = await batch();
    const j1 = await claimed(b);
    const j2 = await claimed(b);
    const a = await pgx.adminPool.connect();
    const c = await pgx.adminPool.connect();
    try {
      await a.query("begin");
      await a.query("set local role levyrail_worker");
      const r1 = await a.query<{ n: number }>("select record_anchor_timestamp_attempt($1, $2, $3) as n", [j1.job, j1.token, randomBytes(8)]); // prettier-ignore
      expect(r1.rows[0]?.n).toBe(1);
      await c.query("set role levyrail_worker");
      const second = sqlstate(c.query("select record_anchor_timestamp_attempt($1, $2, $3) as n", [j2.job, j2.token, randomBytes(8)])); // prettier-ignore
      await new Promise((r) => setTimeout(r, 300));
      await a.query("commit");
      expect(await second).toBe("LRA09");
    } finally {
      await c.query("reset role");
      a.release();
      c.release();
    }
  });

  it("retries: 5, 15, 60 and 240 minutes; the fifth unsettled outcome is failed with no next job; a sixth is refused", async () => {
    const b = await batch();
    let j = await claimed(b);
    const delays = [5, 15, 60, 240];
    for (let n = 1; n <= 5; n++) {
      expect(await attempt(j)).toBe(n);
      const s: Settle = n % 2 === 0 ? { outcome: "unknown", reason: "timeout" } : { outcome: "rejected", reason: "untrusted_tsa" }; // prettier-ignore
      expect(await settle(j, n, s)).toBe(n < 5 ? "pending" : "failed");
      expect(await jobs(b)).toEqual([n < 5 ? ["queued", delays[n - 1]] : ["done", null]]);
      if (n < 5) j = await reclaim(j);
    }
    expect(await events(b)).toEqual([
      [1, "pending", 1, "worker"],
      [2, "pending", 2, "worker"],
      [3, "pending", 3, "worker"],
      [4, "pending", 4, "worker"],
      [5, "failed", 5, "worker"],
    ]);
    expect(await sqlstate(attempt(await claimed(b)))).toBe("LRA10");
    expect((await rows(b)).length).toBe(5);
  });

  it("an unsettled fifth attempt counts toward 5 (§9): another job settles it unknown/timeout after 60 s, failed, the job ended; a sixth is refused", async () => {
    const b = await batch();
    let j = await claimed(b);
    for (let n = 1; n <= 4; n++) {
      expect(await attempt(j)).toBe(n);
      expect(await settle(j, n, { outcome: "unknown", reason: "network" })).toBe("pending");
      j = await reclaim(j);
    }
    // The fifth is recorded and its job is lost before it settles; while it is open nothing more is asked.
    expect(await attempt(j)).toBe(5);
    await q("update receipt_anchor_jobs set status = 'done', claim_token = null, lease_until = null where id = $1", [j.job]); // prettier-ignore
    const j2 = await claimed(b);
    expect(await sqlstate(attempt(j2))).toBe("LRA09");
    // Older than 60 s (the owner, triggers off, ages it): j2 settles it as unknown, timeout.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query("update receipt_anchor_timestamps set requested_at = now() - interval '61 seconds' where batch_id = $1 and attempt = 5", [b]); // prettier-ignore
      await c.query("commit");
    } finally {
      c.release();
    }
    expect(await settle(j2, 5, { outcome: "unknown", reason: "timeout" })).toBe("failed");
    expect((await events(b)).at(-1)).toEqual([5, "failed", 5, "worker"]);
    const [job] = (await q<{ status: string }>("select status from receipt_anchor_jobs where id = $1", [j2.job])).rows; // prettier-ignore
    expect(job?.status).toBe("done");
    expect(await sqlstate(attempt(await claimed(b)))).toBe("LRA10");
    expect((await rows(b)).length).toBe(5);
  });

  it("a stamped settle refused for its gen_time leaves the attempt open: the same job settles it rejected, time_out_of_range", async () => {
    const b = await batch("2026-12-24T00:16:30.400Z");
    const j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    await requestedAt(b, "2026-12-24T00:16:30.400Z");
    expect(await sqlstate(settle(j, 1, { ...(await STAMPED(b)), genTime: "2026-12-24T00:16:29Z" }))).toBe("LRA14"); // prettier-ignore
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: null }]);
    expect(await settle(j, 1, { outcome: "rejected", reason: "time_out_of_range" })).toBe(
      "pending",
    );
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: "rejected", reason: "time_out_of_range" }]); // prettier-ignore
    expect(await events(b)).toEqual([[1, "pending", 1, "worker"]]);
    expect(await jobs(b)).toEqual([["queued", 5]]);
  });

  it("a stamped token holds this batch's imprint: another batch's token is bad input (23514), the attempt stays open", async () => {
    const x = await batch();
    const y = await batch();
    const j = await claimed(x);
    expect(await attempt(j)).toBe(1);
    // A token for batch Y (its imprint, not X's), and one with no imprint at all.
    for (const s of [await STAMPED(y), { ...(await STAMPED(x)), token: randomBytes(600) }]) {
      expect(await sqlstate(settle(j, 1, s))).toBe("23514");
      await expectDbError(settle(j, 1, s), /does not hold the imprint of this batch's root/);
      expect(await rows(x)).toMatchObject([{ attempt: 1, outcome: null }]);
    }
    expect(await events(x)).toEqual([]);
    // Bad input before the time: an imprint-less token with a gen_time out of range is 23514.
    expect(await sqlstate(settle(j, 1, { ...(await STAMPED(y)), genTime: "2000-01-01T00:00:00Z" }))).toBe("23514"); // prettier-ignore
    // X's own imprint, here the whole 32-byte token: stamped.
    const own = await STAMPED(x, 32);
    expect(await settle(j, 1, own)).toBe("stamped");
    expect(await rows(x)).toMatchObject([{ attempt: 1, outcome: "stamped", sha_ok: true }]);
  });

  it("gen_time's window (LRA14): not after the database's clock + 10 minutes, not before requested_at - 10 minutes", async () => {
    /** An open first attempt of a batch built an hour ago (built_at bounds none of these times). */
    const open = async () => {
      const b = await batch(new Date(Date.now() - 3_600_000).toISOString());
      const j = await claimed(b);
      expect(await attempt(j)).toBe(1);
      return { b, j };
    };
    /** The database's time `expr` as RFC 3339 UTC with microseconds. */
    const at = async (expr: string, b: string) =>
      (
        await q<{ t: string }>(
          `select to_char((${expr}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t
             from receipt_anchor_timestamps where batch_id = $1 and attempt = 1`,
          [b],
        )
      ).rows[0]?.t ?? "";
    const cases: [string, string][] = [
      ["clock_timestamp() + interval '10 minutes 1 second'", "LRA14"], // after the ceiling
      ["requested_at - interval '10 minutes 1 second'", "LRA14"], // before the floor
      ["clock_timestamp() + interval '9 minutes 50 seconds'", "stamped"], // inside both
      ["requested_at - interval '9 minutes 59 seconds'", "stamped"],
      ["requested_at", "stamped"],
    ];
    for (const [expr, want] of cases) {
      const { b, j } = await open();
      const genTime = await at(expr, b);
      const call = settle(j, 1, { ...(await STAMPED(b)), genTime });
      expect([expr, want === "stamped" ? await call : await sqlstate(call)]).toEqual([expr, want]);
      expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: want === "stamped" ? "stamped" : null }]); // prettier-ignore
      if (want !== "stamped") {
        await expectDbError(settle(j, 1, { ...(await STAMPED(b)), genTime }), /anchor_timestamp_time_out_of_range/); // prettier-ignore
        // The attempt stays open; the worker settles it as the TSA's time_out_of_range.
        expect(await settle(j, 1, { outcome: "rejected", reason: "time_out_of_range" })).toBe("pending"); // prettier-ignore
      }
    }
  });

  it("a lost reply: the same job and nonce get the open attempt's number back, nothing new; another nonce or job is LRA09", async () => {
    const b = await batch();
    const j = await claimed(b);
    const nonce = randomBytes(8);
    expect(await attempt(j, nonce)).toBe(1);
    expect(await attempt(j, nonce)).toBe(1);
    expect(await attempt(j, Buffer.from(nonce))).toBe(1);
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: null }]);
    // The same job, another nonce: refused as open.
    expect(await sqlstate(attempt(j, randomBytes(8)))).toBe("LRA09");
    // Another job of the batch, the same nonce: refused as open.
    expect(await sqlstate(attempt(await claimed(b), nonce))).toBe("LRA09");
    expect((await rows(b)).length).toBe(1);
    expect(await events(b)).toEqual([]);
    // Once settled, the same nonce is a new request's: refused (23505), never the settled attempt.
    expect(await settle(j, 1, { outcome: "unknown", reason: "timeout" })).toBe("pending");
    const again = await reclaim(j);
    expect(await sqlstate(attempt(again, nonce))).toBe("23505");
    expect(await attempt(again)).toBe(2);
  });

  it("a series started by ops counts from there, and its rows say made_by ops", async () => {
    const b = await batch();
    let j = await claimed(b);
    for (let n = 1; n <= 5; n++) {
      expect(await attempt(j)).toBe(n);
      await settle(j, n, { outcome: "unknown", reason: "network" });
      if (n < 5) j = await reclaim(j);
    }
    // The manual start (record_anchor_timestamp_manual, 0165), as levyrail_ops: its event and job.
    j = await reclaim({ job: await manual(b), token: "" });
    expect(await events(b)).toContainEqual([6, "pending", 5, "ops"]);
    expect(await attempt(j)).toBe(6);
    expect(await settle(j, 6, { outcome: "unknown", reason: "timeout" })).toBe("pending");
    expect(await jobs(b)).toContainEqual(["queued", 5]);
    j = await reclaim(j);
    expect(await attempt(j)).toBe(7);
    expect(await settle(j, 7, await STAMPED(b))).toBe("stamped");
    expect((await rows(b)).map((r) => r.made_by)).toEqual(["worker", "worker", "worker", "worker", "worker", "ops", "ops"]); // prettier-ignore
    // An event's state, made_by and attempt are closed and consistent.
    for (const [state, made, attempt_] of [
      ["unknown", "worker", 1],
      ["stamped", "ops", 7],
      ["pending", "worker", null],
      ["pending", "an operator", 1],
    ] as const)
      // prettier-ignore
      await expectDbError(
        q("insert into receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by) values (gen_random_uuid(), $1, 99, $2, $3, $4)", [b, state, attempt_, made]), // prettier-ignore
        /receipt_anchor_timestamp_events/,
      );
  });

  it("record_anchor_timestamp_manual: EXECUTE for levyrail_ops only, an owner function with a pinned search_path, taking no person", async () => {
    const MANUAL = "record_anchor_timestamp_manual(uuid)";
    const fns = (
      await q<{ role: string; ok: boolean }>(
        "select r as role, has_function_privilege(r, $1, 'EXECUTE') as ok from unnest($2::text[]) r",
        [MANUAL, ROLES],
      )
    ).rows;
    expect(fns.map((r) => [r.role, r.ok])).toEqual(ROLES.map((r) => [r, r === "levyrail_ops"]));
    const [d] = (
      await q<{ definer: boolean; config: string[] | null; pub: number; args: string }>(
        `select p.prosecdef as definer, p.proconfig as config, pg_get_function_arguments(p.oid) as args,
                (select count(*)::int from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  where a.grantee = 0) as pub
           from pg_proc p where p.oid = $1::regprocedure`,
        [MANUAL],
      )
    ).rows;
    expect(d).toEqual({ definer: true, config: ["search_path=pg_catalog, public, pg_temp"], pub: 0, args: "p_batch uuid" }); // prettier-ignore
    // By trying: the API role (in org A's or B's context or none) and the worker are refused.
    const b = await batch();
    await fail5(b, await claimed(b));
    for (const ctx of [orgs.A, orgs.B, null]) {
      const query = sql`select record_anchor_timestamp_manual(${b}::uuid)`;
      await expectDbError(ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query)), /permission denied/); // prettier-ignore
    }
    await expectDbError(pgx.worker.execute(sql`select record_anchor_timestamp_manual(${b}::uuid)`), /permission denied/); // prettier-ignore
    for (const role of ["levyrail_app", "levyrail_worker", "levyrail_auth"])
      expect(await refusal(manual(b, role))).toEqual(["42501", null]);
    expect((await events(b)).length).toBe(5);
  });

  it("search_path: temporary tables of the same names in levyrail_ops's session change nothing in the manual series", async () => {
    const b = await batch();
    await fail5(b, await claimed(b));
    const id = await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql.raw("set local role levyrail_ops"));
      for (const t of [
        "receipt_anchor_jobs (id uuid, kind text, batch_id uuid, status text)",
        "receipt_anchor_batches (id uuid)",
        "receipt_anchor_timestamps (id uuid, batch_id uuid, attempt integer)",
        "receipt_anchor_timestamp_events (id uuid, batch_id uuid, state text)",
      ])
        await tx.execute(sql.raw(`create temp table ${t} on commit drop`));
      const r = await queryRows<{ id: string }>(tx, sql`select record_anchor_timestamp_manual(${b}::uuid)::text as id`); // prettier-ignore
      return r[0]?.id ?? "";
    });
    expect(id).not.toBe("");
    const j = await q<{ kind: string; status: string }>("select kind, status from receipt_anchor_jobs where id = $1", [id]); // prettier-ignore
    expect(j.rows).toEqual([{ kind: "anchor_timestamp", status: "queued" }]);
    expect((await events(b)).length).toBe(6);
  });

  it("record_anchor_timestamp_manual is refused before failed (LRA13 not_failed), for no batch (no_batch), and once a series runs", async () => {
    expect(await refusal(manual(randomUUID()))).toEqual(["LRA13", "no_batch"]);
    expect(await refusal(manual(null))).toEqual(["LRA13", "no_batch"]);
    // No event yet: nothing asked, or an attempt still open.
    const b = await batch();
    expect(await refusal(manual(b))).toEqual(["LRA13", "not_failed"]);
    let j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    expect(await refusal(manual(b))).toEqual(["LRA13", "not_failed"]);
    // Pending: a series runs.
    expect(await settle(j, 1, { outcome: "unknown", reason: "timeout" })).toBe("pending");
    expect(await refusal(manual(b))).toEqual(["LRA13", "not_failed"]);
    // Stamped: nothing more to ask.
    j = await reclaim(j);
    expect(await attempt(j)).toBe(2);
    expect(await settle(j, 2, await STAMPED(b))).toBe("stamped");
    expect(await refusal(manual(b))).toEqual(["LRA13", "not_failed"]);
    // Right after a manual start the latest event is the ops pending one: a second start is refused.
    const c = await batch();
    await fail5(c, await claimed(c));
    await manual(c);
    expect(await refusal(manual(c))).toEqual(["LRA13", "not_failed"]);
    expect(await events(b)).toEqual([[1, "pending", 1, "worker"], [2, "stamped", 2, "worker"]]); // prettier-ignore
    expect((await events(c)).filter((e) => e[3] === "ops")).toEqual([[6, "pending", 5, "ops"]]);
    expect((await jobs(c)).filter((x) => x[0] === "queued").length).toBe(1);
  });

  it("record_anchor_timestamp_manual after failed: an ops event and a queued job; 5 more attempts made_by ops, then failed and LRA10; again", async () => {
    const b = await batch();
    await fail5(b, await claimed(b));
    for (let series = 1; series <= 2; series++) {
      const id = await manual(b);
      const last = 5 * series;
      expect((await events(b)).at(-1)).toEqual([last + series, "pending", last, "ops"]);
      const [job] = (await q<{ kind: string; batch_id: string; status: string; due: boolean }>(
        "select kind, batch_id, status, run_after <= clock_timestamp() as due from receipt_anchor_jobs where id = $1", [id])).rows; // prettier-ignore
      expect(job).toEqual({ kind: "anchor_timestamp", batch_id: b, status: "queued", due: true });
      await fail5(b, await reclaim({ job: id, token: "" }));
      expect((await events(b)).at(-1)).toEqual([last + series + 5, "failed", last + 5, "worker"]);
      expect(await sqlstate(attempt(await claimed(b)))).toBe("LRA10");
    }
    const all = await rows(b);
    expect(all.map((r) => r.made_by)).toEqual([...Array<string>(5).fill("worker"), ...Array<string>(10).fill("ops")]); // prettier-ignore
    // No row holds a person: made_by is the closed code, and no column names anyone.
    const made = await q<{ m: string }>(
      `select made_by as m from receipt_anchor_timestamps where batch_id = $1
       union select made_by from receipt_anchor_timestamp_events where batch_id = $1`,
      [b],
    );
    expect(made.rows.map((r) => r.m).sort()).toEqual(["ops", "worker"]);
  });

  it("record_anchor_timestamp_manual takes the batch's advisory lock: it waits for a settle that writes failed, then starts after it", async () => {
    const b = await batch();
    let j = await claimed(b);
    for (let n = 1; n <= 4; n++) {
      expect(await attempt(j)).toBe(n);
      await settle(j, n, { outcome: "unknown", reason: "network" });
      j = await reclaim(j);
    }
    expect(await attempt(j)).toBe(5);
    const a = await pgx.adminPool.connect();
    try {
      await a.query("begin");
      await a.query("set local role levyrail_worker");
      const r = await a.query<{ s: string }>("select settle_anchor_timestamp($1, $2, 5, 'unknown', 'timeout', null, null, null) as s", [j.job, j.token]); // prettier-ignore
      expect(r.rows[0]?.s).toBe("failed");
      const started = manual(b);
      await new Promise((res) => setTimeout(res, 300));
      await a.query("commit");
      expect(await started).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      a.release();
    }
    expect((await events(b)).slice(-2)).toEqual([[5, "failed", 5, "worker"], [6, "pending", 5, "ops"]]); // prettier-ignore
  });

  it("record_anchor_timestamp_manual, three at once after failed: one starts (one ops event, one queued job), two are LRA13", async () => {
    const b = await batch();
    await fail5(b, await claimed(b));
    // Each call's refusal, or null for the one that started (refusal throws when a call succeeds).
    const got = await Promise.all([1, 2, 3].map(() => refusal(manual(b)).catch(() => null)));
    expect(got.filter((r) => r === null).length).toBe(1);
    expect(got.filter((r) => r !== null)).toEqual([["LRA13", "not_failed"], ["LRA13", "not_failed"]]); // prettier-ignore
    expect((await events(b)).filter((e) => e[3] === "ops")).toEqual([[6, "pending", 5, "ops"]]);
    expect((await jobs(b)).filter((x) => x[0] === "queued")).toEqual([["queued", 0]]);
  });

  it("record_anchor_timestamp_manual writes its ops event and its job together (rule 3): a failing job insert leaves neither", async () => {
    const b = await batch();
    await fail5(b, await claimed(b));
    const before = await events(b);
    await q(`create function public.test_no_timestamp_job() returns trigger language plpgsql as $$
             begin raise exception 'no job' using errcode = 'P0001'; end $$`);
    await q("create trigger zz_test_no_timestamp_job before insert on receipt_anchor_jobs for each row when (new.kind = 'anchor_timestamp') execute function public.test_no_timestamp_job()"); // prettier-ignore
    try {
      expect(await refusal(manual(b))).toEqual(["P0001", null]);
    } finally {
      await q("drop trigger zz_test_no_timestamp_job on receipt_anchor_jobs");
      await q("drop function public.test_no_timestamp_job()");
    }
    expect(await events(b)).toEqual(before);
    expect((await jobs(b)).filter((x) => x[0] === "queued")).toEqual([]);
    // Without the fault the same call starts the series.
    expect(await manual(b)).toMatch(/^[0-9a-f-]{36}$/);
    expect((await events(b)).at(-1)).toEqual([6, "pending", 5, "ops"]);
  });

  it("the state, its event and the next job commit together (rule 3): a failing event leaves all three as they were", async () => {
    const b = await batch();
    const j = await claimed(b);
    expect(await attempt(j)).toBe(1);
    await q(`create function public.test_no_event() returns trigger language plpgsql as $$
             begin raise exception 'no event' using errcode = 'P0001'; end $$`);
    await q("create trigger zz_test_no_event before insert on receipt_anchor_timestamp_events for each row execute function public.test_no_event()"); // prettier-ignore
    try {
      expect(await sqlstate(settle(j, 1, { outcome: "unknown", reason: "timeout" }))).toBe("P0001");
    } finally {
      await q("drop trigger zz_test_no_event on receipt_anchor_timestamp_events");
      await q("drop function public.test_no_event()");
    }
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: null }]);
    expect(await events(b)).toEqual([]);
    const [job] = (await q<{ status: string; claim_token: string }>("select status, claim_token from receipt_anchor_jobs where id = $1", [j.job])).rows; // prettier-ignore
    expect(job).toEqual({ status: "claimed", claim_token: j.token });
    expect(await settle(j, 1, { outcome: "unknown", reason: "timeout" })).toBe("pending");
  });

  it("search_path: a temporary table of the same name in the worker's session changes nothing", async () => {
    const b = await batch();
    const j = await claimed(b);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set role levyrail_worker");
      await c.query(
        "create temp table receipt_anchor_timestamps (id uuid, batch_id uuid, attempt integer)",
      );
      await c.query("create temp table receipt_anchor_timestamp_events (id uuid)");
      const r = await c.query<{ n: number }>(
        "select record_anchor_timestamp_attempt($1, $2, $3) as n",
        [j.job, j.token, randomBytes(8)],
      );
      expect(r.rows[0]?.n).toBe(1);
      const s = await c.query<{ s: string }>(
        "select settle_anchor_timestamp($1, $2, 1, 'unknown', 'timeout', null, null, null) as s",
        [j.job, j.token],
      );
      expect(s.rows[0]?.s).toBe("pending");
    } finally {
      await c.query("reset role; discard temp");
      c.release();
    }
    expect(await rows(b)).toMatchObject([{ attempt: 1, outcome: "unknown" }]);
    expect(await events(b)).toEqual([[1, "pending", 1, "worker"]]);
  });

  it("the queue: anchor_timestamp has a batch and no chain, one queued per batch, claimed and deferred like the others", async () => {
    const b = await batch();
    const add = (status: string, chain: string | null, batchId: string | null = b) =>
      q(
        "insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after) values (gen_random_uuid(), 'anchor_timestamp', $1, $2, $3, now() - interval '1 second')",
        [batchId, chain, status],
      );
    await expectDbError(add("queued", "eip155:8453"), /receipt_anchor_jobs_key/);
    await expectDbError(add("queued", null, null), /receipt_anchor_jobs_key/);
    await add("queued", null);
    await expectDbError(add("queued", null), /receipt_anchor_jobs_one_queued_timestamp/);
    await add("done", null);
    // A queued send of the same batch is another key.
    await q(
      "insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after) values (gen_random_uuid(), 'anchor_send', $1, 'eip155:8453', 'queued', now() + interval '1 day')",
      [b],
    );
    const claimedRows =
      await queryRows<{ job_id: string; kind: string; batch_id: string; chain: string | null; claim_token: string }> // prettier-ignore
      (
        pgx.worker,
        sql`select job_id, kind, batch_id, chain, claim_token from claim_anchor_jobs(100, 60, array['anchor_timestamp'])`,
      );
    const mine = claimedRows.filter((r) => r.batch_id === b);
    expect(mine.map((r) => [r.kind, r.chain])).toEqual([["anchor_timestamp", null]]);
    const c = { job: mine[0]?.job_id ?? "", token: mine[0]?.claim_token ?? "" };
    // While it is claimed, another may be queued; deferring then ends this one as done.
    await add("queued", null);
    const o = await queryRows<{ o: string }>(
      pgx.worker,
      sql`select defer_anchor_job(${c.job}::uuid, ${c.token}::uuid, now() + interval '5 minutes') as o`,
    );
    expect(o[0]?.o).toBe("done");
    await expectDbError(
      queryRows(pgx.worker, sql`select * from claim_anchor_jobs(1, 60, array['anchor_tsa'])`),
      /known kinds only/,
    );
  });
});

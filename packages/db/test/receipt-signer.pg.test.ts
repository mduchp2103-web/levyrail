// REAL POSTGRES: the worker's wrappers of the signing functions (ADR-018a §2.4, §2.5, PR 3):
// receiptSignInput, recordReceiptSignature with its five refusal classes, deferSigningJob. Each
// runs as levyrail_worker in the claimed job's org. Tenants A and B; C for the erasure.
import { createHash, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type ClaimRef,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  sqlStateOf,
  type Db,
  cmsDrafts,
  deferSigningJob,
  jobs,
  receiptSignInput,
  receiptUnsignedReason,
  recordReceiptSignature,
  recordVerification,
  withOrg,
} from "../src/index.js";
import { T0, action, authorize, move, queue, workflow } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B" | "C";
type Key = { kid: string; raw: Buffer; priv: KeyObject; pub: KeyObject };
type Json = null | string | number | Json[] | { [k: string]: Json };

const ISS = "https://api.signer.example";

/** RFC 8785 for the payload's shapes: sorted keys, no spaces; strings and integers only. */
const jcs = (v: Json): string =>
  Array.isArray(v)
    ? `[${v.map(jcs).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${jcs(v[k] ?? null)}`)
          .join(",")}}`
      : JSON.stringify(v);

const newKey = (): Key => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { kid: `lr-202612-${h}`, raw, priv: privateKey, pub: publicKey };
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest();

describePg("receipt signer wrappers (worker side, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, DelegatedTenant>;
  const key = newKey();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B", "C"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 48 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(500 + i),
        })),
      );
      ten[k] = t;
    }
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      key.kid,
      key.raw,
      ISS,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const succeeded = async (k: K) => {
    const t = ten[k];
    const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w${String(++n)}`));
    const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `s${String(n)}`));
    await withOrg(pgx.app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) => queue(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) =>
      move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"),
    );
    await move(pgx.admin, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    return a.id;
  };
  const claimOf = async (k: K, actionId: string, at?: Date): Promise<ClaimRef> => {
    const when = at === undefined ? sql`clock_timestamp()` : sql`${at.toISOString()}::timestamptz`;
    const got = await withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<{ job_id: string; claim_token: string; action_id: string }>(
        tx,
        sql`select job_id, claim_token, action_id
            from claim_jobs(50, ${when}, 600, array['receipt_sign'])`,
      ),
    );
    const mine = got.find((c) => c.action_id === actionId);
    if (mine === undefined) throw new Error("no receipt_sign job was claimed for the action");
    return { jobId: mine.job_id, claimToken: mine.claim_token };
  };
  const signed = (p: Record<string, unknown>, version: number) => {
    const payload = Buffer.from(
      jcs({ ...(p as Record<string, Json>), iss: ISS, receipt_version: version }),
    );
    return {
      payload,
      payloadSha256: sha(payload),
      kid: key.kid,
      signature: sign(null, payload, key.priv),
      now: new Date(),
    };
  };
  const input = (k: K, c: ClaimRef) =>
    withOrg(pgx.worker, ten[k].org, (tx) => receiptSignInput(tx, c));
  const record = (k: K, c: ClaimRef, s: ReturnType<typeof signed>) =>
    withOrg(pgx.worker, ten[k].org, (tx) => recordReceiptSignature(tx, c, s));
  /** The refusal class of a call, `accepted`, or the SQLSTATE of any other error. */
  const outcome = async (p: Promise<unknown>) => {
    try {
      await p;
      return "accepted";
    } catch (err) {
      if (err instanceof ReceiptSignRefused) return err.refusal;
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const c = (e as { code?: unknown }).code;
        if (typeof c === "string") return c;
      }
      return "no-code";
    }
  };
  const job = async (id: string) =>
    (
      await queryRows<{ status: string; run_after: string }>(
        pgx.admin,
        sql`select status, run_after from jobs where id = ${id}::uuid`,
      )
    )[0];
  const verified = async (k: K, actionId: string, result: CheckOutcome["result"]) => {
    const t = ten[k];
    const [j] = await withOrg(pgx.app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const [v] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === j?.id);
    const at = new Date(T0.getTime() + 1000);
    await withOrg(pgx.worker, t.org, (tx) =>
      recordVerification(
        tx,
        { jobId: v?.job_id ?? "", claimToken: v?.claim_token ?? "", orgId: t.org, actionId },
        [{ check: "rest_readback", result, evidence: { status: "publish" }, checkedAt: at }],
        new Date(T0.getTime() + 2000),
      ),
    );
  };

  it("reads the input, stores version 1 and ends the job; a second job with the same bytes is receipt_already_signed", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      const c = await claimOf(k, a);
      const p = await input(k, c);
      const core = await queryRows<{ p: Record<string, unknown> }>(
        pgx.admin,
        sql`select receipt_payload_core(${a}::uuid) as p`,
      );
      expect(p).toEqual(core[0]?.p);
      expect(p).not.toHaveProperty("iss");
      const sent = signed(p, 1);
      expect(await record(k, c, sent)).toBe(1);
      // What is stored is exactly what was sent, and its signature verifies over its payload.
      const [row] = await queryRows<{
        payload: Buffer;
        payload_sha256: Buffer;
        kid: string;
        signature: Buffer;
      }>(
        pgx.admin,
        sql`select payload, payload_sha256, kid, signature from receipt_signatures
             where action_id = ${a}::uuid`,
      );
      expect(row?.payload.equals(sent.payload)).toBe(true);
      expect(row?.payload_sha256.equals(sent.payloadSha256)).toBe(true);
      expect(row?.kid).toBe(key.kid);
      expect(row?.signature.equals(sent.signature)).toBe(true);
      expect(
        verify(null, row?.payload ?? Buffer.alloc(0), key.pub, row?.signature ?? Buffer.alloc(0)),
      ).toBe(true);
      expect((await job(c.jobId))?.status).toBe("done");
      await pgx.admin.insert(jobs).values({
        orgId: ten[k].org,
        kind: "receipt_sign",
        actionId: a,
        runAfter: new Date(Date.now() - 1000),
      });
      const c2 = await claimOf(k, a);
      expect(await outcome(record(k, c2, signed(await input(k, c2), 1)))).toBe(
        "receipt_already_signed",
      );
    }
  });

  it("maps content changed, key unusable and drift to their classes; other errors pass through with their SQLSTATE", async () => {
    const a = await succeeded("A");
    const c = await claimOf("A", a);
    const p = await input("A", c);
    expect(await outcome(record("A", c, signed({ ...p, type: "cms.delete_post" }, 1)))).toBe(
      "receipt_content_changed",
    );
    expect(await outcome(record("A", c, { ...signed(p, 1), kid: "lr-202612-00000000" }))).toBe(
      "receipt_key_unusable",
    );
    // A 63-byte signature is malformed input (23514), not one of the five classes.
    const s = signed(p, 1);
    const short = await outcome(record("A", c, { ...s, signature: s.signature.subarray(1) }));
    expect(short).toBe("23514");
    // Its error carries a fixed message and the SQLSTATE, never the query's parameters.
    const err = await record("A", c, { ...s, signature: s.signature.subarray(1) }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ReceiptSignerDbError);
    expect((err as ReceiptSignerDbError).message).toBe("record_receipt_signature failed");
    expect((err as ReceiptSignerDbError).code).toBe("23514");
    const shown = inspect(err, { depth: 8 });
    expect(shown).not.toContain(c.claimToken);
    expect(shown).not.toContain("params");
    // Drift: the stored basis is moved ahead (setup only, guards off), then the content changes.
    expect(await record("A", c, signed(p, 1))).toBe(1);
    await pgx.adminPool.query(`begin;
      alter table receipt_signatures disable trigger user;
      update receipt_signatures set basis_event_seq = basis_event_seq + 100 where action_id = '${a}';
      alter table receipt_signatures enable trigger user;
      commit;`);
    await verified("A", a, "pass");
    const c2 = await claimOf("A", a);
    expect(await outcome(record("A", c2, signed(await input("A", c2), 2)))).toBe("receipt_drift");
  });

  it("another org's session cannot read or record the job, and the API role cannot call the wrappers' functions", async () => {
    const a = await succeeded("A");
    const c = await claimOf("A", a);
    // Under B's org the job is not visible: a plain refusal, never A's payload.
    expect(await outcome(withOrg(pgx.worker, ten.B.org, (tx) => receiptSignInput(tx, c)))).toBe(
      "23514",
    );
    const p = await input("A", c);
    expect(
      await outcome(
        withOrg(pgx.worker, ten.B.org, (tx) => recordReceiptSignature(tx, c, signed(p, 1))),
      ),
    ).toBe("23514");
    expect(await outcome(withOrg(pgx.app, ten.A.org, (tx) => receiptSignInput(tx, c)))).toBe(
      "42501",
    );
    expect(
      await outcome(
        withOrg(pgx.app, ten.A.org, (tx) =>
          deferSigningJob(tx, c, new Date(Date.now() + 3_600_000)),
        ),
      ),
    ).toBe("42501");
    const runAfter = (await job(c.jobId))?.run_after;
    expect(
      await outcome(
        withOrg(pgx.worker, ten.B.org, (tx) =>
          deferSigningJob(tx, c, new Date(Date.now() + 3_600_000)),
        ),
      ),
    ).toBe("23514");
    expect(await job(c.jobId)).toEqual({ status: "claimed", run_after: runAfter });
    expect(
      await queryRows(
        pgx.admin,
        sql`select 1 from receipt_signatures where action_id = ${a}::uuid`,
      ),
    ).toEqual([]);
    // B's own valid claim with A's payload: what was signed is not B's action's content.
    const b = await succeeded("B");
    const cb = await claimOf("B", b);
    expect(await outcome(record("B", cb, signed(p, 1)))).toBe("receipt_content_changed");
  });

  it("defers a claimed job to run_after, or ends it as done when another job of its kind is queued", async () => {
    const a = await succeeded("B");
    const c = await claimOf("B", a);
    const later = new Date(Date.now() + 3_600_000);
    expect(await withOrg(pgx.worker, ten.B.org, (tx) => deferSigningJob(tx, c, later))).toBe(
      "deferred",
    );
    const j = await job(c.jobId);
    expect(j?.status).toBe("queued");
    expect(new Date(j?.run_after ?? 0).getTime()).toBe(later.getTime());
    // Claimed again at a time after run_after, with a second job queued behind it.
    const c2 = await claimOf("B", a, new Date(later.getTime() + 1000));
    await verified("B", a, "pass");
    expect(await withOrg(pgx.worker, ten.B.org, (tx) => deferSigningJob(tx, c2, later))).toBe(
      "done",
    );
    expect((await job(c2.jobId))?.status).toBe("done");
  });

  it("pass-through codes: a socket error has no SQLSTATE; a doubled call is 55P03 with one row; REPEATABLE READ is 0A000", async () => {
    // A node-pg socket error carries code ECONNRESET: no answer from the database.
    expect(sqlStateOf(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBe(
      undefined,
    );
    const socket = {
      execute: () =>
        Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
    } as unknown as Db;
    const lost = await receiptSignInput(socket, {
      jobId: "00000000-0000-0000-0000-000000000000",
      claimToken: "00000000-0000-0000-0000-000000000000",
    }).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(ReceiptSignerDbError);
    expect((lost as ReceiptSignerDbError).code).toBeUndefined();
    // The same claim twice: the second call finds the claim gone (the job is done).
    const a = await succeeded("A");
    const c = await claimOf("A", a);
    const s = signed(await input("A", c), 1);
    expect(await record("A", c, s)).toBe(1);
    const twice = await record("A", c, s).catch((e: unknown) => e);
    expect(twice).toBeInstanceOf(ReceiptSignerDbError);
    expect((twice as ReceiptSignerDbError).code).toBe("55P03");
    expect(
      await queryRows(
        pgx.admin,
        sql`select 1 from receipt_signatures where action_id = ${a}::uuid`,
      ),
    ).toHaveLength(1);
    // Not READ COMMITTED: refused before anything is read.
    const b = await succeeded("B");
    const cb = await claimOf("B", b);
    const sb = signed(await input("B", cb), 1);
    const rr = await pgx.worker
      .transaction(
        async (tx) => {
          await tx.execute(sql`select set_config('app.org_id', ${ten.B.org}, true)`);
          return recordReceiptSignature(tx, cb, sb);
        },
        { isolationLevel: "repeatable read" },
      )
      .catch((e: unknown) => e);
    expect(rr).toBeInstanceOf(ReceiptSignerDbError);
    expect((rr as ReceiptSignerDbError).code).toBe("0A000");
  });

  it("an erased org's job is receipt_org_erased for both the input and the record", async () => {
    const t = ten.C;
    const a = await succeeded("C");
    const c = await claimOf("C", a);
    const p = await input("C", c);
    await withOrg(pgx.worker, t.org, (tx) =>
      tx.execute(
        sql`select finish_job(d.job_id, 'done', d.claim_token)
            from claim_jobs(50, ${T0.toISOString()}::timestamptz, 600, array['dispatch']) d`,
      ),
    );
    const [person] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'owner@c.example') returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, 'owner', p.id from p returning person_id as id`,
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      t.org,
    ]);
    await pgx.adminPool.query(
      "select class from erase_account($1::uuid, 'operator one', 'request', false)",
      [person?.id],
    );
    expect(await outcome(input("C", c))).toBe("receipt_org_erased");
    expect(await outcome(record("C", c, signed(p, 1)))).toBe("receipt_org_erased");
    // Another tenant still signs.
    const b = await succeeded("B");
    const cb = await claimOf("B", b);
    expect(await record("B", cb, signed(await input("B", cb), 1))).toBe(1);
  });

  /** An issuer of exactly `len` characters that the key table admits: `https://` and labels. */
  const issuerOfLength = (len: number, ch: string) => {
    const body = len - "https://".length;
    const labels: string[] = [];
    for (let left = body; left > 0;) {
      const take = Math.min(60, left - (labels.length > 0 ? 1 : 0));
      labels.push(ch.repeat(take));
      left -= take + (labels.length > 1 ? 1 : 0);
    }
    const s = `https://${labels.join(".")}`;
    if (s.length !== len) throw new Error("issuer length");
    return s;
  };

  it("the writer's 16 KiB limit is the reader's: 16384 bytes is signed and not held, 16385 is refused and held (C4 nit on #1443)", async () => {
    const at = new Date(T0.getTime() + 1000);
    const verifiedWith = async (k: K, a: string, m: number) => {
      const t = ten[k];
      const [j] = await withOrg(pgx.app, t.org, (tx) =>
        tx
          .insert(jobs)
          .values({ orgId: t.org, kind: "verify", actionId: a, runAfter: T0 })
          .returning(),
      );
      const [v] = (
        await queryRows<{ job_id: string; claim_token: string }>(
          pgx.worker,
          sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
        )
      ).filter((r) => r.job_id === j?.id);
      await withOrg(pgx.worker, t.org, (tx) =>
        recordVerification(
          tx,
          { jobId: v?.job_id ?? "", claimToken: v?.claim_token ?? "", orgId: t.org, actionId: a },
          Array.from({ length: m }, () => ({
            check: "rest_readback" as const,
            result: "unknown" as const,
            evidence: { status: "publish" },
            checkedAt: at,
          })),
          new Date(T0.getTime() + 2000),
        ),
      );
    };
    /** The payload's bytes with an empty iss and version 1, and the bytes of one check. */
    const size = async (a: string) => {
      const [r] = await queryRows<{ n: number; one: number }>(
        pgx.admin,
        sql`select octet_length(receipt_jcs(receipt_payload_core(${a}::uuid)
                  || jsonb_build_object('iss', '', 'receipt_version', 1))) as n,
                   octet_length(receipt_jcs(receipt_payload_core(${a}::uuid) -> 'verification' -> 'checks' -> 0)) as one`,
      );
      return { n: Number(r?.n), one: Number(r?.one) };
    };
    for (const k of ["A", "B"] as const) {
      // A probe with one check gives the fixed part; the action gets as many equal checks as
      // leave 120 to 190 bytes for the issuer (at most 267 characters, 0116).
      const probe = await succeeded(k);
      await verifiedWith(k, probe, 1);
      const p1 = await size(probe);
      const m = Math.floor((16_384 - 120 - p1.n) / (p1.one + 1)) + 1;
      const a = await succeeded(k);
      await verifiedWith(k, a, m);
      const t = ten[k];
      const n = (await size(a)).n;
      expect(n).toBeGreaterThan(16_384 - 267);
      const fits = issuerOfLength(16_384 - n, k.toLowerCase());
      const over = issuerOfLength(16_385 - n, k.toLowerCase());
      const keys = { fits: newKey(), over: newKey() };
      for (const [iss, kk] of [
        [fits, keys.fits],
        [over, keys.over],
      ] as const) {
        await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
          kk.kid,
          kk.raw,
          iss,
        ]);
      }
      const reason = (iss: string) =>
        withOrg(pgx.app, t.org, (tx) => receiptUnsignedReason(tx, a, iss));
      expect(await reason(fits)).toBe("not_signed_yet");
      expect(await reason(over)).toBe("held_for_review");
      const c = await claimOf(k, a);
      const p = await input(k, c);
      const bytes = (iss: string, kk: Key) => {
        const payload = Buffer.from(
          jcs({ ...(p as Record<string, Json>), iss, receipt_version: 1 }),
        );
        return {
          payload,
          payloadSha256: sha(payload),
          kid: kk.kid,
          signature: sign(null, payload, kk.priv),
          now: new Date(),
        };
      };
      const tooBig = bytes(over, keys.over);
      expect(tooBig.payload.length).toBe(16_385);
      expect(await outcome(record(k, c, tooBig))).toBe("23514");
      const justFits = bytes(fits, keys.fits);
      expect(justFits.payload.length).toBe(16_384);
      expect(await record(k, c, justFits)).toBe(1);
      expect(await reason(fits)).toBeNull();
    }
  });

  it("the reason's reads are bounded per table: no sequential scan, and few rows fetched from each table with many other actions present (C4 nit on #1443)", async () => {
    // With sequential scans off a table with no usable index is still read in full, through any
    // index (seq_scan stays 0); the rows fetched show it. 25 more actions per org, each with a
    // queued signing job, make such a read fetch at least 25 rows.
    const probes: [K, string, string, boolean][] = [];
    for (const k of ["A", "B"] as const) {
      // Signed, then verified: the content moved and a receipt_sign job is queued.
      const moved = await succeeded(k);
      const c = await claimOf(k, moved);
      expect(await record(k, c, signed(await input(k, c), 1))).toBe(1);
      await verified(k, moved, "pass");
      // Never signed, its job queued, an issuer with no key: the path that reads jobs.
      const fresh = await succeeded(k);
      probes.push([k, moved, ISS, false], [k, fresh, "https://none.signer.example", true]);
      for (let i = 0; i < 25; i++) await succeeded(k);
    }
    // Outside a transaction: drops the dead index entries of these writes, which an open
    // transaction in another database on the same server would otherwise keep visible to the
    // index scans below as entries read (C14 8052502051, C11 8053493265).
    await pgx.admin.execute(sql`vacuum (analyze) actions, jobs`);
    for (const [k, a, iss, readsJobs] of probes) {
      const got = await withOrg(pgx.app, ten[k].org, async (tx) => {
        type S = { t: string; s: number; r: number };
        const stats = () =>
          queryRows<S>(
            tx,
            // Rows read: by sequential scans, heap rows fetched, and index entries read (an
            // index-only scan over a whole index fetches no heap row).
            sql`select t.relname::text as t, t.seq_scan::int as s,
                       (coalesce(t.seq_tup_read, 0) + coalesce(t.idx_tup_fetch, 0)
                        + coalesce((select sum(pg_stat_get_xact_tuples_returned(i.indexrelid))
                                      from pg_index i where i.indrelid = t.relid), 0))::int as r
                  from pg_stat_xact_user_tables t`,
          );
        await tx.execute(sql`set local enable_seqscan = off`);
        const before = new Map((await stats()).map((x) => [x.t, x]));
        const reason = await receiptUnsignedReason(tx, a, iss);
        const seq: Record<string, number> = {};
        const rows: Record<string, number> = {};
        for (const x of await stats()) {
          const b = before.get(x.t);
          if (x.s !== (b?.s ?? 0)) seq[x.t] = x.s - (b?.s ?? 0);
          if (x.r !== (b?.r ?? 0)) rows[x.t] = x.r - (b?.r ?? 0);
        }
        return { reason, seq, rows };
      });
      expect(got.reason).toBe("not_signed_yet");
      expect(got.seq).toEqual({});
      expect(got.rows.actions ?? 0).toBeGreaterThan(0);
      if (readsJobs) expect(got.rows.jobs ?? 0).toBeGreaterThan(0);
      for (const [t, r] of Object.entries(got.rows))
        expect(r, `${t}: ${String(r)} rows read`).toBeLessThanOrEqual(12);
    }
  });
});

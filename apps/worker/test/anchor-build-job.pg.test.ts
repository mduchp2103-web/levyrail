// REAL POSTGRES: the worker's anchor build job (ADR-023 §3, §6.1; PR 4). The job reads
// anchor_batch_input as levyrail_worker, builds the tree (§2.2) and records it; the database
// rebuilds every leaf and path, so a stored batch is itself the check of the worker's tree. Tenants
// A and B (an org, a site and an action each) sign on past days; signatures are written as the
// owner with triggers off for that insert only (signed_at is otherwise the time of the write).
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  AnchorBatchTooLargeToSend,
  AnchorDbError,
  AnchorRefused,
  type AnchorJob,
  claimAnchorJobs,
  finishAnchorJob,
  queueAnchorBuild,
  withOrg,
} from "@levyrail/db";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { action, tenant, workflow } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  ANCHOR_BUILD_RETRY_MS,
  type AnchorBuildDeps,
  nextBuildTime,
  retryTime,
  runAnchorBuild,
} from "../src/anchor-build-job.js";

/** Counts the reads and records, and makes the next record calls fail as given. */
const spy = vi.hoisted(() => ({ input: 0, record: 0, fail: [] as Error[] }));
vi.mock("@levyrail/db", async (importOriginal) => {
  const m = await importOriginal<typeof import("@levyrail/db")>();
  return {
    ...m,
    anchorBatchInput: (...a: Parameters<typeof m.anchorBatchInput>) => {
      spy.input++;
      return m.anchorBatchInput(...a);
    },
    recordAnchorBatch: (...a: Parameters<typeof m.recordAnchorBatch>) => {
      spy.record++;
      const f = spy.fail.shift();
      return f === undefined ? m.recordAnchorBatch(...a) : Promise.reject(f);
    },
  };
});

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const DAY = 86_400_000;

describe("the job's times", () => {
  it("nextBuildTime: the first 00:15 UTC at least a minute after now", () => {
    const at = (iso: string) => nextBuildTime(new Date(iso)).toISOString();
    expect(at("2026-12-17T00:13:59.999Z")).toBe("2026-12-17T00:15:00.000Z");
    // Within the minute's margin (a database clock a little ahead): the next day's.
    expect(at("2026-12-17T00:14:30.000Z")).toBe("2026-12-18T00:15:00.000Z");
    expect(at("2026-12-17T00:15:00.000Z")).toBe("2026-12-18T00:15:00.000Z");
    expect(at("2026-12-31T23:59:00.000Z")).toBe("2027-01-01T00:15:00.000Z");
  });

  it("retryTime: never between 00:00 and 00:15 UTC", () => {
    const at = (iso: string) => retryTime(new Date(iso), 3_600_000).toISOString();
    expect(at("2026-12-17T23:05:00.000Z")).toBe("2026-12-18T00:15:00.000Z");
    expect(at("2026-12-17T23:20:00.000Z")).toBe("2026-12-18T00:20:00.000Z");
    expect(at("2026-12-17T10:00:00.000Z")).toBe("2026-12-17T11:00:00.000Z");
  });
});

describePg("anchor build job (ADR-023 §3, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<"A" | "B", { org: string; action: string }>;
  let kid = "";
  let version = 0;
  let midnight = new Date(0);
  const lines: string[] = [];
  const deps = (over: Partial<AnchorBuildDeps> = {}): AnchorBuildDeps => ({
    chains: [BASE, SOLANA],
    dayBudgetMs: 5_000,
    log: (l) => lines.push(l),
    ...over,
  });

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const raw = async (f: (c: pg.PoolClient) => Promise<unknown>) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await f(c);
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
  };
  /** A signature of `k`'s action signed `daysAgo` days before today, 01:00 UTC. */
  const sign = async (k: "A" | "B", daysAgo: number) => {
    const id = randomUUID();
    version += 1;
    const payload = Buffer.from(`{"n":${String(version)}}`);
    await raw((c) =>
      c.query(
        `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
           payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
         values ($1, $2, $3, $4, $5, $6, sha256($6), $7, 1, 0, $8)`,
        [id, ten[k].org, ten[k].action, version, kid, payload, randomBytes(64),
          new Date(midnight.getTime() - daysAgo * DAY + 3_600_000)], // prettier-ignore
      ),
    );
    return id;
  };
  /** A build job queued by queue_anchor_build, made due, and claimed by claim_anchor_jobs. */
  const claimed = async (leaseSeconds = 600): Promise<AnchorJob> => {
    await queueAnchorBuild(pgx.worker);
    await raw((c) =>
      c.query(
        "update receipt_anchor_jobs set run_after = now() where kind = 'anchor_build' and status = 'queued'",
      ),
    );
    const [j] = await claimAnchorJobs(pgx.worker, 1, leaseSeconds, ["anchor_build"]);
    if (j === undefined) throw new Error("fixture: no build job claimed");
    return j;
  };
  const job = async (id: string) =>
    (
      await q<{ status: string; run_after: Date }>(
        "select status, run_after from receipt_anchor_jobs where id = $1",
        [id],
      )
    ).rows[0];
  const batches = async () =>
    (
      await q<{ period: string; size: number; leaves: string[] }>(
        `select b.period::text as period, b.tree_size as size,
                array(select l.signature_id::text from receipt_anchor_leaves l
                       where l.batch_id = b.id order by l.signature_id) as leaves
           from receipt_anchor_batches b order by b.cut_at`,
      )
    ).rows;
  const sends = async () =>
    (
      await q<{ chain: string }>(
        "select chain from receipt_anchor_jobs where kind = 'anchor_send' order by chain",
      )
    ).rows.map((r) => r.chain);
  /** The label of a batch of signatures signed `daysAgo` days ago: that UTC date (§2.3). */
  const dayOf = (daysAgo: number) =>
    new Date(midnight.getTime() - daysAgo * DAY).toISOString().slice(0, 10);

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 2, org));
      const w = await withOrg(pgx.app, org, (tx) => workflow(tx, t, "w"));
      const a = await withOrg(pgx.app, org, (tx) => action(tx, t, w, `build-${k}`));
      ten[k] = { org, action: a.id };
    }
    const { publicKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    kid = `lr-202612-${createHash("sha256").update(pub).digest("hex").slice(0, 8)}`;
    await q("select add_receipt_signing_key($1, $2, 'https://api.anchor.example')", [kid, pub]);
    midnight =
      (await q<{ m: Date }>("select date_trunc('day', now(), 'UTC') as m")).rows[0]?.m ?? midnight;
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    lines.length = 0;
    spy.input = 0;
    spy.record = 0;
    spy.fail.length = 0;
    await q(
      "create or replace function anchor_cap() returns integer language sql immutable set search_path = pg_catalog, public, pg_temp as $$ select 1048576 $$",
    );
    await raw(async (c) => {
      for (const t of [
        "receipt_anchor_events",
        "receipt_anchor_attempts",
        "receipt_anchor_leaves",
        "receipt_anchor_batches",
        "receipt_anchor_jobs",
        "receipt_signatures",
      ])
        await c.query(`delete from ${t}`);
    });
  });

  it("builds every missed day, oldest first, with both tenants, then waits for the next 00:15", async () => {
    const a3 = await sign("A", 3);
    const b3 = await sign("B", 3);
    const a1 = await sign("A", 1);
    const b1 = await sign("B", 1);
    const j = await claimed();
    const now = () => new Date();
    expect(await runAnchorBuild(pgx.worker, deps(), j, now)).toBe("built");
    const got = await batches();
    // One batch per day, each with its own label; the database rebuilt every leaf and path.
    expect(got).toEqual([
      { period: dayOf(3), size: 16, leaves: [a3, b3].sort() },
      { period: dayOf(1), size: 16, leaves: [a1, b1].sort() },
    ]);
    expect(await sends()).toEqual([BASE, BASE, SOLANA, SOLANA]);
    const after = await job(j.jobId);
    expect(after?.status).toBe("queued");
    expect(after?.run_after.toISOString()).toBe(nextBuildTime(new Date()).toISOString());
    expect(lines.filter((l) => l.startsWith("anchor_batch_built"))).toHaveLength(2);
    // No secret in the log: each line is one of the fixed shapes, and no stored salt (hex or
    // base64), no JWS and no claim token appears in it.
    const SHAPE =
      /^(anchor_batch_built cut=\d{4}-\d{2}-\d{2}T00:00:00\.000Z leaves=\d+ tree_size=\d+|anchor_alert reason=[a-z_]+|anchor_build_lease_short built=\d+)$/;
    for (const l of lines) expect(l).toMatch(SHAPE);
    const secrets = (
      await q<{ salt: string; b64: string; jws: string }>(
        `select encode(l.salt, 'hex') as salt, encode(l.salt, 'base64') as b64,
                anchor_jws(s.kid, s.payload, s.signature) as jws
           from receipt_anchor_leaves l join receipt_signatures s on s.id = l.signature_id`,
      )
    ).rows;
    expect(secrets).toHaveLength(4);
    const log = lines.join("\n");
    for (const x of secrets) for (const v of [x.salt, x.b64, x.jws]) expect(log).not.toContain(v);
    expect(log).not.toContain(j.claimToken);
  });

  it("finish_anchor_job ends a claimed job once; a second call finds no claim (55P03)", async () => {
    const j = await claimed();
    expect(j).toMatchObject({ kind: "anchor_build", batchId: null, chain: null, claims: 1 });
    expect(j.leaseUntil.getTime()).toBeGreaterThan(Date.now() + 500_000);
    await finishAnchorJob(pgx.worker, j);
    expect((await job(j.jobId))?.status).toBe("done");
    const err = await finishAnchorJob(pgx.worker, j).catch((e: unknown) => e);
    expect((err as AnchorDbError).code).toBe("55P03");
  });

  it("a day with nothing to build stores nothing and waits for the next 00:15", async () => {
    const j = await claimed();
    expect(await runAnchorBuild(pgx.worker, deps(), j, () => new Date())).toBe("nothing_to_build");
    expect(await batches()).toEqual([]);
    expect(spy.record).toBe(0);
    expect((await job(j.jobId))?.status).toBe("queued");
  });

  it("one refusal reads again from a fresh read and builds", async () => {
    await sign("A", 1);
    await sign("B", 1);
    const j = await claimed();
    spy.fail.push(new AnchorRefused("anchor_batch_mismatch"));
    expect(await runAnchorBuild(pgx.worker, deps(), j, () => new Date())).toBe("built");
    expect(spy.record).toBe(2);
    // Three reads: the refused day, the fresh read after the refusal, and the empty one at the end.
    expect(spy.input).toBe(3);
    expect(await batches()).toHaveLength(1);
    expect(lines.some((l) => l.startsWith("anchor_alert"))).toBe(false);
  });

  it("a tree too large to hand over (the serialisation of the leaves fails) is handled as the cap", async () => {
    await sign("A", 1);
    const j = await claimed();
    spy.fail.push(new AnchorBatchTooLargeToSend());
    const t0 = Date.now();
    expect(await runAnchorBuild(pgx.worker, deps(), j, () => new Date())).toBe(
      "deferred_too_large",
    );
    expect(lines).toContain("anchor_alert reason=anchor_batch_too_large");
    const at = (await job(j.jobId))?.run_after.getTime() ?? 0;
    expect(at).toBeGreaterThanOrEqual(t0 + ANCHOR_BUILD_RETRY_MS);
    expect(at).toBeLessThanOrEqual(Date.now() + ANCHOR_BUILD_RETRY_MS + 16 * 60_000);
  });

  it("an erasure in flight (LRE01) is handled as a refusal: read again once, then alert and wait", async () => {
    await sign("A", 1);
    await sign("B", 1);
    const j = await claimed();
    const erasing = () =>
      new AnchorDbError("record_anchor_batch", "LRE01", new Error("erasure in flight"));
    spy.fail.push(erasing());
    expect(await runAnchorBuild(pgx.worker, deps(), j, () => new Date())).toBe("built");
    expect(spy.record).toBe(2);
    await raw((c) => c.query("delete from receipt_anchor_leaves"));
    await raw((c) => c.query("delete from receipt_anchor_events"));
    await raw((c) => c.query("delete from receipt_anchor_jobs where kind = 'anchor_send'"));
    await raw((c) => c.query("delete from receipt_anchor_batches"));
    const k = await claimed();
    spy.record = 0;
    spy.fail.push(erasing(), erasing());
    expect(await runAnchorBuild(pgx.worker, deps(), k, () => new Date())).toBe("deferred_mismatch");
    expect(spy.record).toBe(2);
    expect(lines).toContain("anchor_alert reason=anchor_batch_mismatch");
  });

  it("a second refusal in the same run alerts, stores nothing and waits 1 hour", async () => {
    await sign("A", 1);
    await sign("B", 1);
    const j = await claimed();
    spy.fail.push(
      new AnchorRefused("anchor_batch_mismatch"),
      new AnchorRefused("anchor_batch_mismatch"),
    );
    const t0 = Date.now();
    expect(await runAnchorBuild(pgx.worker, deps(), j, () => new Date())).toBe("deferred_mismatch");
    expect(spy.record).toBe(2);
    expect(lines).toContain("anchor_alert reason=anchor_batch_mismatch");
    const after = await job(j.jobId);
    expect(after?.status).toBe("queued");
    expect(after?.run_after.getTime()).toBeGreaterThanOrEqual(t0 + ANCHOR_BUILD_RETRY_MS);
    expect(after?.run_after.getTime()).toBeLessThanOrEqual(
      Date.now() + ANCHOR_BUILD_RETRY_MS + 16 * 60_000,
    );
    expect(await batches()).toEqual([]);
  });

  it("above the cap: an alert, nothing stored, and the job waits 1 hour (no day is folded)", async () => {
    await q(
      "create or replace function anchor_cap() returns integer language sql immutable set search_path = pg_catalog, public, pg_temp as $$ select 2 $$",
    );
    await sign("A", 1);
    await sign("B", 1);
    await sign("A", 1);
    const j = await claimed();
    const t0 = Date.now();
    expect(await runAnchorBuild(pgx.worker, deps(), j, () => new Date())).toBe(
      "deferred_too_large",
    );
    expect(lines).toContain("anchor_alert reason=anchor_batch_too_large");
    expect(spy.record).toBe(0);
    expect(await batches()).toEqual([]);
    const at = (await job(j.jobId))?.run_after.getTime() ?? 0;
    expect(at).toBeGreaterThanOrEqual(t0 + ANCHOR_BUILD_RETRY_MS);
    expect(at).toBeLessThanOrEqual(Date.now() + ANCHOR_BUILD_RETRY_MS + 16 * 60_000);
  });

  it("a day starts only if it fits the lease; the job is left claimed for the next hand-out", async () => {
    await sign("A", 1);
    const j = await claimed(2);
    expect(
      await runAnchorBuild(pgx.worker, deps({ dayBudgetMs: 5_000 }), j, () => new Date()),
    ).toBe("lease_short");
    expect(spy.record).toBe(0);
    expect((await job(j.jobId))?.status).toBe("claimed");
  });

  it("a claim that is gone is an error with 55P03, and nothing is stored", async () => {
    await sign("B", 1);
    const j = await claimed();
    await q("update receipt_anchor_jobs set claim_token = gen_random_uuid() where id = $1", [
      j.jobId,
    ]);
    const err = await runAnchorBuild(pgx.worker, deps(), j, () => new Date()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnchorDbError);
    expect((err as AnchorDbError).code).toBe("55P03");
    expect(await batches()).toEqual([]);
  });

  it("a refusal other than the build's own is thrown, not retried", async () => {
    await sign("A", 1);
    const j = await claimed();
    spy.fail.push(new AnchorRefused("anchor_attempt_live"));
    await expect(runAnchorBuild(pgx.worker, deps(), j, () => new Date())).rejects.toBeInstanceOf(
      AnchorRefused,
    );
    expect(spy.record).toBe(1);
  });

  it("a RangeError from anywhere but the serialisation is thrown, not handled as the cap (C4's nit on #1540)", async () => {
    await sign("A", 1);
    const j = await claimed();
    spy.fail.push(new RangeError("an argument check"));
    await expect(runAnchorBuild(pgx.worker, deps(), j, () => new Date())).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(spy.record).toBe(1);
    expect(lines.join("\n")).not.toContain("anchor_batch_too_large");
  });
});

// REAL POSTGRES: the worker's anchor build job (ADR-023 §3, §6.1; PR 4). The job reads
// anchor_batch_input as levyrail_worker, builds the tree (§2.2) and records it; the database
// rebuilds every leaf and path, so a stored batch is itself the check of the worker's tree. Tenants
// A and B (an org, a site and an action each) sign on past days; signatures are written as the
// owner with triggers off for that insert only (signed_at is otherwise the time of the write).
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { AnchorDbError, AnchorRefused, type AnchorJob, withOrg } from "@levyrail/db";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { action, tenant, workflow } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  ANCHOR_BUILD_RETRY_MS,
  type AnchorBuildDeps,
  nextBuildTime,
  runAnchorBuild,
} from "../src/anchor-build-job.js";

/** Makes the next record calls fail as given (a refusal the database would give). */
const spy = vi.hoisted(() => ({ record: 0, fail: [] as Error[] }));
vi.mock("@levyrail/db", async (importOriginal) => {
  const m = await importOriginal<typeof import("@levyrail/db")>();
  return {
    ...m,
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

describe("nextBuildTime", () => {
  it("is the next 00:15 UTC strictly after now", () => {
    expect(nextBuildTime(new Date("2026-12-17T00:14:59.999Z")).toISOString()).toBe(
      "2026-12-17T00:15:00.000Z",
    );
    expect(nextBuildTime(new Date("2026-12-17T00:15:00.000Z")).toISOString()).toBe(
      "2026-12-18T00:15:00.000Z",
    );
    expect(nextBuildTime(new Date("2026-12-31T23:59:00.000Z")).toISOString()).toBe(
      "2027-01-01T00:15:00.000Z",
    );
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
  /** A claimed build job, as claim_anchor_jobs hands it out. */
  const claimed = async (leaseMs = 600_000): Promise<AnchorJob> => {
    const token = randomUUID();
    const lease = new Date(Date.now() + leaseMs);
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), 'anchor_build', 'claimed', now(), $2, $1, 1) returning id`,
      [token, lease],
    );
    return {
      jobId: r.rows[0]?.id ?? "",
      kind: "anchor_build",
      batchId: null,
      chain: null,
      claims: 1,
      claimToken: token,
      leaseUntil: lease,
    };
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
    // No secret in the log: no salt, no JWS, no claim token.
    expect(lines.join("\n")).not.toContain(j.claimToken);
    expect(lines.join("\n")).not.toContain(kid);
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
    expect(await batches()).toHaveLength(1);
    expect(lines.some((l) => l.startsWith("anchor_alert"))).toBe(false);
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
    expect((await job(j.jobId))?.run_after.getTime()).toBeGreaterThanOrEqual(
      t0 + ANCHOR_BUILD_RETRY_MS,
    );
  });

  it("a day starts only if it fits the lease; the job is left claimed for the next hand-out", async () => {
    await sign("A", 1);
    const j = await claimed(2_000);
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
});

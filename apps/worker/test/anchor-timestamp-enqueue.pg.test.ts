// REAL POSTGRES: the build job enqueues each batch's anchor_timestamp job in one transaction with
// record_anchor_batch when the authority is configured (ADR-035 §4 Jobs, rule 3): both commit or
// neither. Without it nothing is enqueued. Tenants A and B sign on the same past day, so the batch
// holds two orgs' receipts (rule 16); signatures are written as the owner with triggers off.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { type AnchorJob, claimAnchorJobs, queueAnchorBuild, withOrg } from "@levyrail/db";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { action, tenant, workflow } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type AnchorBuildDeps, runAnchorBuild } from "../src/anchor-build-job.js";

/** The next enqueue calls fail with these errors, after the batch was recorded in the transaction. */
const spy = vi.hoisted(() => ({ fail: [] as Error[], enqueued: 0 }));
vi.mock("@levyrail/db", async (importOriginal) => {
  const m = await importOriginal<typeof import("@levyrail/db")>();
  return {
    ...m,
    enqueueAnchorTimestamp: async (...a: Parameters<typeof m.enqueueAnchorTimestamp>) => {
      spy.enqueued++;
      const id = await m.enqueueAnchorTimestamp(...a);
      const f = spy.fail.shift();
      if (f !== undefined) throw f;
      return id;
    },
  };
});

const DAY = 86_400_000;

describePg("anchor build enqueues the timestamp job (ADR-035 §4 Jobs, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<"A" | "B", { org: string; action: string }>;
  let kid = "";
  let version = 0;
  let midnight = new Date(0);
  const lines: string[] = [];
  const deps = (timestamps: boolean): AnchorBuildDeps => ({
    chains: ["eip155:8453"],
    dayBudgetMs: 5_000,
    timestamps,
    log: (l) => lines.push(l),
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
  const claimed = async (): Promise<AnchorJob> => {
    await queueAnchorBuild(pgx.worker);
    await raw((c) => c.query("update receipt_anchor_jobs set run_after = now() where kind = 'anchor_build' and status = 'queued'")); // prettier-ignore
    const [j] = await claimAnchorJobs(pgx.worker, 1, 600, ["anchor_build"]);
    if (j === undefined) throw new Error("fixture: no build job claimed");
    return j;
  };
  const state = async () => ({
    batches: (await q<{ id: string; orgs: number }>(
      `select b.id, (select count(distinct s.org_id)::int from receipt_anchor_leaves l
                       join receipt_signatures s on s.id = l.signature_id where l.batch_id = b.id) as orgs
         from receipt_anchor_batches b`)).rows, // prettier-ignore
    timestampJobs: (await q<{ batch_id: string; status: string }>(
      "select batch_id, status from receipt_anchor_jobs where kind = 'anchor_timestamp'")).rows, // prettier-ignore
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 2, org));
      const w = await withOrg(pgx.app, org, (tx) => workflow(tx, t, "w"));
      const a = await withOrg(pgx.app, org, (tx) => action(tx, t, w, `ts-${k}`));
      ten[k] = { org, action: a.id };
    }
    const { publicKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    kid = `lr-202612-${createHash("sha256").update(pub).digest("hex").slice(0, 8)}`;
    await q("select add_receipt_signing_key($1, $2, 'https://api.anchor.example')", [kid, pub]);
    midnight = (await q<{ m: Date }>("select date_trunc('day', now(), 'UTC') as m")).rows[0]?.m ?? midnight; // prettier-ignore
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    lines.length = 0;
    spy.fail.length = 0;
    spy.enqueued = 0;
    await raw(async (c) => {
      for (const t of [
        "receipt_anchor_timestamp_events",
        "receipt_anchor_timestamps",
        "receipt_anchor_events",
        "receipt_anchor_attempts",
        "receipt_anchor_leaves",
        "receipt_anchor_batches",
        "receipt_anchor_jobs",
        "receipt_signatures",
      ])
        // prettier-ignore
        await c.query(`delete from ${t}`);
    });
  });

  it("with the authority configured, the batch of two orgs and its timestamp job commit together", async () => {
    await sign("A", 2);
    await sign("B", 2);
    expect(await runAnchorBuild(pgx.worker, deps(true), await claimed(), () => new Date())).toBe("built"); // prettier-ignore
    const s = await state();
    expect(s.batches.map((b) => b.orgs)).toEqual([2]);
    expect(s.timestampJobs).toEqual([{ batch_id: s.batches[0]?.id, status: "queued" }]);
  });

  it("an enqueue that fails after the record leaves neither the batch nor the job; the next run stores both", async () => {
    await sign("A", 2);
    await sign("B", 2);
    spy.fail.push(new Error("lost"));
    await expect(runAnchorBuild(pgx.worker, deps(true), await claimed(), () => new Date())).rejects.toThrow("lost"); // prettier-ignore
    expect(spy.enqueued).toBe(1);
    expect(await state()).toEqual({ batches: [], timestampJobs: [] });
    await raw((c) => c.query("update receipt_anchor_jobs set lease_until = now() - interval '1 second' where kind = 'anchor_build'")); // prettier-ignore
    expect(await runAnchorBuild(pgx.worker, deps(true), await claimed(), () => new Date())).toBe("built"); // prettier-ignore
    const s = await state();
    expect(s.batches).toHaveLength(1);
    expect(s.timestampJobs).toEqual([{ batch_id: s.batches[0]?.id, status: "queued" }]);
  });

  it("without the authority nothing is enqueued", async () => {
    await sign("A", 2);
    await sign("B", 2);
    expect(await runAnchorBuild(pgx.worker, deps(false), await claimed(), () => new Date())).toBe("built"); // prettier-ignore
    const s = await state();
    expect(s.batches).toHaveLength(1);
    expect(s.timestampJobs).toEqual([]);
    expect(spy.enqueued).toBe(0);
  });
});

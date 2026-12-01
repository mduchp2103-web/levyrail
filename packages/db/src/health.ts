import { sql } from "drizzle-orm";
import type { Db } from "./db.js";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

/** The newest applied migration (LEV-005 §1.6): what `/ready` compares with the build. */
export async function schemaVersion(db: Db): Promise<{ hash: string; createdAt: bigint } | null> {
  const [r] = await rows<{ hash: string; created_at: string | number | bigint }>(
    db,
    sql`select hash, created_at from levyrail_schema_version()`,
  );
  return r === undefined ? null : { hash: r.hash, createdAt: BigInt(r.created_at) };
}

/**
 * Whether the migration with this hash was applied to this database (issue #292). `/ready` uses
 * it to tell a database that is ahead of the build (a rollback by SHA: still healthy) from one
 * with another history. False for anything that is not an applied hash; never throws for a
 * malformed one.
 */
export async function schemaHas(db: Db, hash: string): Promise<boolean> {
  const [r] = await rows<{ has: boolean }>(db, sql`select levyrail_schema_has(${hash}) as has`);
  return r?.has === true;
}

/**
 * Records that this worker process is alive, stamped by the database clock.
 *
 * With `timeoutMs`, the write runs in its own transaction with `statement_timeout` and
 * `lock_timeout` set to it, so a stalled or blocked write is ended by the database and gives its
 * connection back (C4 review of #223).
 */
export async function workerHeartbeat(
  db: Db,
  workerId: string,
  releaseSha: string,
  timeoutMs?: number,
): Promise<void> {
  if (timeoutMs === undefined) {
    await db.execute(sql`select worker_heartbeat(${workerId}, ${releaseSha})`);
    return;
  }
  const ms = String(Math.max(1, Math.floor(timeoutMs)));
  await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', ${ms}, true)`);
    await tx.execute(sql`select set_config('lock_timeout', ${ms}, true)`);
    await tx.execute(sql`select worker_heartbeat(${workerId}, ${releaseSha})`);
  });
}

export interface WorkerHeartbeat {
  readonly workerId: string;
  readonly releaseSha: string;
  readonly seenAt: Date;
  /** Milliseconds since the heartbeat, measured on the database clock. */
  readonly ageMs: number;
}

/** The most recent heartbeat of any worker, or null when none was ever written. */
export async function latestWorkerHeartbeat(db: Db): Promise<WorkerHeartbeat | null> {
  const [r] = await rows<{
    worker_id: string;
    release_sha: string;
    seen_at: Date | string;
    age_ms: string | number | bigint;
  }>(db, sql`select worker_id, release_sha, seen_at, age_ms from latest_worker_heartbeat()`);
  if (r === undefined) return null;
  const seenAt = new Date(r.seen_at);
  const ageMs = Number(r.age_ms);
  if (Number.isNaN(seenAt.getTime()) || !Number.isSafeInteger(ageMs))
    throw new Error("latest_worker_heartbeat returned an unreadable row");
  return { workerId: r.worker_id, releaseSha: r.release_sha, seenAt, ageMs };
}

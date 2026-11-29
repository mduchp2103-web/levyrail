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

/** Records that this worker process is alive, stamped by the database clock. */
export async function workerHeartbeat(db: Db, workerId: string, releaseSha: string): Promise<void> {
  await db.execute(sql`select worker_heartbeat(${workerId}, ${releaseSha})`);
}

export interface WorkerHeartbeat {
  readonly workerId: string;
  readonly releaseSha: string;
  readonly seenAt: Date;
}

/** The most recent heartbeat of any worker, or null when none was ever written. */
export async function latestWorkerHeartbeat(db: Db): Promise<WorkerHeartbeat | null> {
  const [r] = await rows<{ worker_id: string; release_sha: string; seen_at: Date | string }>(
    db,
    sql`select worker_id, release_sha, seen_at from latest_worker_heartbeat()`,
  );
  return r === undefined
    ? null
    : { workerId: r.worker_id, releaseSha: r.release_sha, seenAt: new Date(r.seen_at) };
}

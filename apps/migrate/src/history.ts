import type pg from "pg";
import { MigrateError } from "./config.js";

/** A migration file of the build, as drizzle's `readMigrationFiles` gives it. */
export interface LocalMigration {
  readonly hash: string;
  readonly folderMillis: number;
}
/** A row of `drizzle.__drizzle_migrations`; `created_at` is a bigint, read as text. */
export interface RecordedMigration {
  readonly hash: string;
  readonly createdAt: string;
}

/** Fixed messages (issue #285): the job's output never carries a hash or a time. */
export const HISTORY_DIVERGED =
  "the database records a migration that is not in this build and is not newer than it: another history, nothing was applied on top of it";
export const HISTORY_INCOMPLETE =
  "the database does not record every migration of this build: a migration file was skipped";

/**
 * drizzle's migrator applies only the files later than the newest recorded row: a file of the
 * build that is older than that row and was never applied is skipped, silently (issue #285). So
 * the job compares the whole history, not the newest hash:
 * - a recorded hash the build does not have, at or before the build's newest file, is another
 *   history (`before` and `after` migrating: before, so nothing is applied on top of it);
 * - rows later than the build's newest file are a newer build's (a rollback by SHA): allowed;
 * - `after` migrating, every file of the build is recorded.
 */
export function historyProblem(
  local: readonly LocalMigration[],
  recorded: readonly RecordedMigration[],
  phase: "before" | "after",
): string | null {
  if (local.length === 0) return HISTORY_INCOMPLETE;
  const mine = new Set(local.map((m) => m.hash));
  const newest = local.reduce(
    (max, m) => (BigInt(m.folderMillis) > max ? BigInt(m.folderMillis) : max),
    0n,
  );
  if (recorded.some((r) => !mine.has(r.hash) && BigInt(r.createdAt) <= newest))
    return HISTORY_DIVERGED;
  if (phase === "after") {
    const seen = new Set(recorded.map((r) => r.hash));
    if (local.some((m) => !seen.has(m.hash))) return HISTORY_INCOMPLETE;
  }
  return null;
}

/** Reads the recorded history (none when the table does not exist yet) and refuses a bad one. */
export async function checkHistory(
  c: pg.ClientBase,
  local: readonly LocalMigration[],
  phase: "before" | "after",
): Promise<void> {
  const table = await c.query<{ t: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations')::text as t",
  );
  const recorded =
    table.rows[0]?.t == null
      ? []
      : (
          await c.query<{ hash: string; created_at: string }>(
            "select hash, created_at::text as created_at from drizzle.__drizzle_migrations",
          )
        ).rows.map((r) => ({ hash: r.hash, createdAt: r.created_at }));
  const problem = historyProblem(local, recorded, phase);
  if (problem !== null) throw new MigrateError(problem);
}

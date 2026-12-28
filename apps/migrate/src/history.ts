import type pg from "pg";
import { MigrateError } from "./config.js";

/** A migration file of the build, as drizzle's `readMigrationFiles` gives it. */
export interface LocalMigration {
  readonly hash: string;
  readonly folderMillis: number;
}
/** A row of `drizzle.__drizzle_migrations`; `created_at` is a nullable bigint, read as text. */
export interface RecordedMigration {
  readonly hash: string;
  readonly createdAt: string | null;
}

/** Fixed messages (issue #285): the job's output never carries a hash or a time. */
export const HISTORY_DIVERGED =
  "the database records a migration that is not in this build and is not newer than it, or one without a time: another history";
export const HISTORY_INCOMPLETE =
  "the database does not record every migration of this build: a migration file was skipped";
export const HISTORY_NO_BUILD = "this build carries no migration file";

/** The time of a recorded row as a whole number, or null when it has none that can be read. */
function timeOf(row: RecordedMigration): bigint | null {
  return row.createdAt !== null && /^-?[0-9]{1,19}$/.test(row.createdAt)
    ? BigInt(row.createdAt)
    : null;
}

/**
 * drizzle's migrator applies only the files later than the newest recorded row: a file of the
 * build that is older than that row and was never applied is skipped, silently (issue #285). So
 * the job compares the whole history, not the newest hash:
 * - a recorded hash the build does not have, at or before the build's newest file, is another
 *   history (`before` and `after` migrating: before, so nothing is applied on top of it);
 * - a recorded row without a readable time is another history, whatever its hash: drizzle sorts
 *   a NULL first and reads it as time 0, so it would apply every file again;
 * - rows later than the build's newest file are a newer build's (a rollback by SHA): allowed;
 * - `after` migrating, every file of the build is recorded.
 */
export function historyProblem(
  local: readonly LocalMigration[],
  recorded: readonly RecordedMigration[],
  phase: "before" | "after",
): string | null {
  if (local.length === 0) return HISTORY_NO_BUILD;
  const mine = new Set(local.map((m) => m.hash));
  const newest = local.reduce(
    (max, m) => (BigInt(m.folderMillis) > max ? BigInt(m.folderMillis) : max),
    0n,
  );
  for (const row of recorded) {
    const at = timeOf(row);
    if (at === null || (!mine.has(row.hash) && at <= newest)) return HISTORY_DIVERGED;
  }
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
          await c.query<{ hash: string; created_at: string | null }>(
            "select hash, created_at::text as created_at from drizzle.__drizzle_migrations",
          )
        ).rows.map((r) => ({ hash: r.hash, createdAt: r.created_at }));
  const problem = historyProblem(local, recorded, phase);
  if (problem !== null) throw new MigrateError(problem);
}

/** The time of the newest recorded row: drizzle runs the files later than it. 0: none recorded. */
export async function newestRecorded(c: pg.ClientBase): Promise<number> {
  const table = await c.query<{ t: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations')::text as t",
  );
  if (table.rows[0]?.t == null) return 0;
  const r = await c.query<{ m: string | null }>(
    "select max(created_at)::text as m from drizzle.__drizzle_migrations",
  );
  return Number(r.rows[0]?.m ?? 0);
}

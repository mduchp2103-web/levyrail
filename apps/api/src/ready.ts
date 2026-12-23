import type { RuntimeEnv } from "@levyrail/contracts";
import { MIGRATIONS_FOLDER, latestWorkerHeartbeat, schemaHas, schemaVersion } from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Hono } from "hono";
import type { Env } from "./auth.js";

export interface MigrationMark {
  /** What drizzle records for a migration file: the SHA-256 of its SQL. */
  readonly hash: string;
  /** The migration's time in the journal (`created_at` in the database), ms. */
  readonly createdAt: bigint;
}

/** The newest migration shipped with this build. */
export function buildMigration(): MigrationMark {
  const last = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).at(-1);
  if (last === undefined) throw new Error("this build ships no migration");
  return { hash: last.hash, createdAt: BigInt(last.folderMillis) };
}

/** The hash of the newest migration shipped with this build. */
export const buildMigrationHash = (): string => buildMigration().hash;

export interface ReadyDeps {
  readonly db: Db;
  /** Default: the build's newest migration. */
  readonly expectedMigration?: MigrationMark;
  /** Only the hash; the time is the build's. Kept for callers that set just this. */
  readonly expectedMigrationHash?: string;
  /** Budget for the database answer, ms (spec LEV-005 §1.6: 2 s). */
  readonly readyTimeoutMs?: number;
  /** How long one check's result is shared by later callers, ms (default 1 000). */
  readonly readyCacheMs?: number;
  /**
   * The environment this process runs as (`LEVYRAIL_ENV`, already checked at start-up): sent as the
   * `Levyrail-Env` header of every answer of this route, so that an operator can see from outside which one is
   * running (`curl -sI <api>/ready`). One of three fixed words, never a variable's value; absent in
   * a test app that does not name it.
   */
  readonly runtimeEnv?: RuntimeEnv;
}

type Outcome =
  | {
      readonly ready: true;
      readonly schema: "current" | "ahead";
      readonly heartbeatAgeMs: number | null;
    }
  | { readonly ready: false; readonly reason: "database" | "schema" };

const within = <T>(work: Promise<T>, ms: number): Promise<T | "late"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      resolve("late");
    }, ms);
  });
  return Promise.race([work, late]).finally(() => {
    clearTimeout(timer);
  });
};

/**
 * `GET /ready` (spec LEV-005 §1.6): 200 only when the database answers as the runtime role within
 * the budget **and** its newest migration is the one this build was made for. Anything else is
 * 503 with one of two fixed reasons; no error text, host or version leaves. The newest worker
 * heartbeat age (database clock) is reported, never a gate. No credential: the answer holds
 * nothing about a tenant.
 *
 * The route is public and polled, so it must not be able to take the pool:
 * - **single flight**: at most one check runs; concurrent callers share it, and its result is
 *   reused for `readyCacheMs`. One `/ready` storm costs one connection.
 * - **the database ends a slow check**, not only the race here: the check runs in a transaction
 *   with `statement_timeout` and `lock_timeout` set to the budget, so its connection returns to
 *   the pool even when a lock or a slow query holds it.
 * The build's migration hash is computed when the app is created: a build without its migration
 * files fails at start-up, not inside this handler.
 */
export function registerReadyRoute(app: Hono<Env>, deps: ReadyDeps): void {
  const built = deps.expectedMigration ?? buildMigration();
  const expected: MigrationMark =
    deps.expectedMigrationHash === undefined
      ? built
      : { hash: deps.expectedMigrationHash, createdAt: built.createdAt };
  const budget = deps.readyTimeoutMs ?? 2_000;
  const cacheMs = deps.readyCacheMs ?? 1_000;

  const check = async (): Promise<Outcome> => {
    const work = deps.db.transaction(async (tx) => {
      const ms = String(budget);
      await tx.execute(
        sql`select set_config('statement_timeout', ${ms}, true), set_config('lock_timeout', ${ms}, true)`,
      );
      // Throws when the database is unreachable or not migrated at all (function missing).
      const version = await schemaVersion(tx);
      // Only a database that is newer than the build needs to say whether the build's own
      // migration is in its history. `schemaHas` throws when it cannot read the history (no
      // `drizzle` schema, no function): then the answer is "not ready", never an error text.
      let hasBuild = false;
      if (version !== null && version.createdAt > expected.createdAt) {
        try {
          // A savepoint, so a failed read does not abort the transaction around it.
          hasBuild = await tx.transaction((sp) => schemaHas(sp, expected.hash));
        } catch {
          hasBuild = false;
        }
      }
      return { version, hasBuild };
    });
    // A check that loses the race must not become an unhandled rejection later.
    work.catch(() => undefined);
    let found: { version: Awaited<ReturnType<typeof schemaVersion>>; hasBuild: boolean } | "late";
    try {
      found = await within(work, budget);
    } catch {
      return { ready: false, reason: "database" };
    }
    if (found === "late") return { ready: false, reason: "database" };
    // Ready when the database is at the build's migration, or ahead of it **and the build's own
    // migration is in its history** (a rollback to an older release: migrations are forward-only
    // and compatible with the previous release, see the deploy runbook). A later row alone does
    // not prove that: another history can be later too. Behind, or another history → not ready.
    const db = found.version;
    if (db === null || db.createdAt < expected.createdAt) return { ready: false, reason: "schema" };
    if (db.createdAt === expected.createdAt && db.hash !== expected.hash)
      return { ready: false, reason: "schema" };
    if (db.createdAt > expected.createdAt && !found.hasBuild)
      return { ready: false, reason: "schema" };
    const schema = db.createdAt === expected.createdAt ? "current" : "ahead";
    // Information only: a failing or slow heartbeat read does not make the API unready.
    const beat = latestWorkerHeartbeat(deps.db).catch(() => null);
    const h = await within(beat, budget);
    return { ready: true, schema, heartbeatAgeMs: h === "late" || h === null ? null : h.ageMs };
  };

  let inFlight: Promise<Outcome> | undefined;
  let last: { at: number; outcome: Outcome } | undefined;
  const shared = (): Promise<Outcome> => {
    if (last !== undefined && Date.now() - last.at < cacheMs) return Promise.resolve(last.outcome);
    inFlight ??= check()
      .then((outcome) => {
        last = { at: Date.now(), outcome };
        return outcome;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };

  const environment: Record<string, string> =
    deps.runtimeEnv === undefined ? {} : { "Levyrail-Env": deps.runtimeEnv };
  app.get("/ready", async () => {
    const o = await shared();
    return o.ready
      ? Response.json(
          { status: "ready", worker: { heartbeat_age_ms: o.heartbeatAgeMs } },
          // `ahead`: an older release running on a newer database (rollback). Information for
          // operators, in a header so the body stays what it was.
          {
            status: 200,
            headers: { "Cache-Control": "no-store", "Levyrail-Schema": o.schema, ...environment },
          },
        )
      : Response.json(
          { status: "not_ready", reason: o.reason },
          {
            status: 503,
            headers: { "Cache-Control": "no-store", "Retry-After": "5", ...environment },
          },
        );
  });
}

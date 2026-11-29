import { MIGRATIONS_FOLDER, latestWorkerHeartbeat, schemaVersion } from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Hono } from "hono";
import type { Env } from "./auth.js";

/** The hash of the newest migration shipped with this build (what drizzle records when it runs). */
export function buildMigrationHash(): string {
  const hash = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).at(-1)?.hash;
  if (hash === undefined) throw new Error("this build ships no migration");
  return hash;
}

export interface ReadyDeps {
  readonly db: Db;
  /** Default: the build's newest migration. */
  readonly expectedMigrationHash?: string;
  /** Budget for the database answer, ms (spec LEV-005 §1.6: 2 s). */
  readonly readyTimeoutMs?: number;
}

type NotReady = "database" | "schema";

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
 * heartbeat is reported (age on the database clock), never a gate. No credential: the answer
 * holds nothing about a tenant.
 */
export function registerReadyRoute(app: Hono<Env>, deps: ReadyDeps): void {
  let expected = deps.expectedMigrationHash;
  const budget = deps.readyTimeoutMs ?? 2_000;
  const notReady = (reason: NotReady) =>
    Response.json(
      { status: "not_ready", reason },
      { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" } },
    );

  app.get("/ready", async () => {
    expected ??= buildMigrationHash();
    const check = (async () => {
      // Throws when the database is unreachable or not migrated at all (function missing).
      const version = await schemaVersion(deps.db);
      // The heartbeat is information only: its failure does not make the API unready.
      const heartbeat = await latestWorkerHeartbeat(deps.db).catch(() => null);
      return { version, heartbeat };
    })();
    // A check that loses the race must not become an unhandled rejection later.
    check.catch(() => undefined);
    let result: Awaited<typeof check> | "late";
    try {
      result = await within(check, budget);
    } catch {
      return notReady("database");
    }
    if (result === "late") return notReady("database");
    if (result.version?.hash !== expected) return notReady("schema");
    const h = result.heartbeat;
    return Response.json(
      {
        status: "ready",
        worker:
          h === null
            ? { heartbeat_age_ms: null, release_sha: null }
            : { heartbeat_age_ms: h.ageMs, release_sha: h.releaseSha },
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  });
}

// REAL POSTGRES and real gpg. The restore drill (deploy spec §5, ADR-003 check 3): drill.sh backs up
// a migrated database, restores it into a scratch database and compares migration hashes, RLS flags,
// append-only triggers and row counts; a source that changed after the backup, or a missing
// protection, must fail it. Needs a pg_dump and a pg_restore of the server's major version, the
// machine's own or those of the server's image (helpers/pg-tools.ts). Without them it is skipped on a
// developer's machine and fails in CI.
// Two-tenant data: the source holds two orgs, and the comparison is of counts only.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";
import { pgTools } from "./helpers/pg-tools.js";

const root = resolve(import.meta.dirname, "../..");
const adminUrl = process.env.DATABASE_URL;
const libpq = (database: string): Record<string, string> => {
  const u = new URL(adminUrl ?? "postgres://x@localhost/x");
  return {
    PGHOST: u.hostname,
    PGPORT: u.port === "" ? "5432" : u.port,
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: database,
  };
};
const suffix = randomBytes(5).toString("hex");
const source = `levyrail_drill_${suffix}`;
const work = mkdtempSync(join(tmpdir(), "levyrail-drill-"));
mkdirSync(join(work, "bin"));
const tools =
  adminUrl === undefined
    ? { path: "", missing: "DATABASE_URL is not set" }
    : pgTools(libpq("postgres"), join(work, "bin"));
const dumpOk = tools.missing === undefined;
const run = (script: string, args: string[], env: Record<string, string>) =>
  spawnSync("bash", [resolve(root, script), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${tools.path}${process.env.PATH ?? ""}`,
      HOME: work,
      BACKUP_DIR: join(work, "out"),
      ...libpq(source),
      ...env,
    },
  });
async function onDb<T>(database: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
  const u = new URL(adminUrl ?? "postgres://x@localhost/x");
  u.pathname = `/${database}`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}

// A drill that cannot run is seen: the reason is in the name of the case, and CI, which has the
// server's image, may not skip it.
if (!dumpOk)
  it(`the restore drill can run here: ${tools.missing}`, (c) => {
    if (process.env.CI !== undefined && adminUrl !== undefined)
      expect(tools.missing).toBeUndefined();
    c.skip();
  });

describe.skipIf(!dumpOk)("restore drill on a migrated database (real PostgreSQL)", () => {
  beforeAll(async () => {
    mkdirSync(join(work, "out"), { recursive: true });
    await onDb("postgres", async (c) => {
      await c.query(
        `do $$ begin begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end; end $$`,
      );
      await c.query(`create database ${source}`);
    });
    const u = new URL(adminUrl ?? "");
    u.pathname = `/${source}`;
    await runMigrations(
      loadMigrateConfig({
        LEVYRAIL_ENV: "production",
        MIGRATION_DATABASE_URL: u.toString(),
        LEVYRAIL_RUNTIME_ROLE: `levyrail_dr_${suffix}`,
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: `drill-${randomBytes(16).toString("hex")}`,
        LEVYRAIL_WORKER_RUNTIME_ROLE: `levyrail_drwk_${suffix}`,
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: `drill-${randomBytes(16).toString("hex")}`,
      }),
    );
    await onDb(source, (c) =>
      c.query(
        "insert into organizations (id, kind, name) values (gen_random_uuid(), 'platform', 'Drill A'), (gen_random_uuid(), 'platform', 'Drill B')",
      ),
    );
  }, 180_000);
  afterAll(async () => {
    await onDb("postgres", async (c) => {
      await c.query(`drop database if exists ${source} with (force)`);
      await c.query(`drop role if exists levyrail_dr_${suffix}, levyrail_drwk_${suffix}`);
    });
    rmSync(work, { recursive: true, force: true });
  });

  it("backs up, restores into a scratch database and verifies, in one command, with the times", () => {
    const out = run("infra/backup/drill.sh", [], { BACKUP_ALLOW_PLAINTEXT: "1" });
    expect([out.status, out.stderr.slice(-300)]).toEqual([0, expect.any(String)]);
    expect(out.stdout).toMatch(/Applied migration timestamps and hashes match/);
    expect(out.stdout).toMatch(/RLS flags, append-only triggers and per-table row counts match/);
    expect(out.stdout).toMatch(
      /^drill ok: backup \d+ s, restore and verify \d+ s, archive \d+ bytes, levyrail-/m,
    );
    // The scratch database was dropped again.
    const left = spawnSync(
      "psql",
      ["-XAt", "-c", "select count(*) from pg_database where datname like 'levyrail_verify_%'"],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", ...libpq("postgres") },
      },
    ).stdout.trim();
    expect(Number(left)).toBe(0);
    expect(readdirSync(join(work, "out")).filter((f) => f.endsWith(".dump"))).toHaveLength(1);
  }, 240_000);

  it("fails when the source changed after the backup (counts differ), and says so", async () => {
    const backup = run("infra/backup/backup.sh", [], { BACKUP_ALLOW_PLAINTEXT: "1" }).stdout.trim();
    expect(backup).toMatch(/\.dump$/);
    await onDb(source, (c) =>
      c.query(
        "insert into organizations (id, kind, name) values (gen_random_uuid(), 'platform', 'Drill C')",
      ),
    );
    const out = run("infra/backup/verify-restore.sh", [backup], { BACKUP_ALLOW_PLAINTEXT: "1" });
    expect(out.status).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(/count.*organizations/);
  }, 240_000);

  it("fails when the archive was corrupted (checksum), before any database is created", () => {
    const files = readdirSync(join(work, "out")).filter((f) => f.endsWith(".dump"));
    const target = join(work, "out", files[0] ?? "");
    spawnSync("bash", ["-c", `printf 'x' >> '${target}'`]);
    const out = run("infra/backup/restore.sh", [target, `levyrail_never_${suffix}`], {
      BACKUP_ALLOW_PLAINTEXT: "1",
      PGDATABASE: "postgres",
    });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toMatch(/SHA-256 mismatch/);
  });
});

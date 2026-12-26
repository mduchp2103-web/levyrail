// F16-45 (R12 / W6): a restore into a fresh server stops at the first group role the dump grants to and that the
// server does not have. The script must name the missing role, say what to do, drop the half-made database and
// exit non-zero; on success its warnings are still shown. The PostgreSQL client programs are stand-ins on PATH (no
// server, no tenant data: two tenants N/A), so the case runs everywhere, also where the client version differs.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const restore = resolve(import.meta.dirname, "../..", "infra/backup/restore.sh");
const work = mkdtempSync(join(tmpdir(), "levyrail-rs-"));
const bin = join(work, "bin");
const calls = join(work, "calls.log");
let dump = "";

const stub = (name: string, body: string) => {
  const p = join(bin, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
};

beforeAll(() => {
  mkdirSync(bin);
  // The role check of the script (one restricted levyrail_app) and the database calls.
  stub("psql", `echo "psql" >> "${calls}"; cat > /dev/null; echo 1`);
  stub("createdb", `echo "createdb $*" >> "${calls}"`);
  stub("dropdb", `echo "dropdb $*" >> "${calls}"`);
  stub(
    "pg_restore",
    `cat > /dev/null; if [ "$STUB_RESTORE" = missing ]; then echo 'pg_restore: error: role "levyrail_auth" does not exist' >&2; echo 'pg_restore: error: role "levyrail_worker" does not exist' >&2; echo 'pg_restore: error: role "levyrail_auth" does not exist' >&2; exit 1; fi; echo 'pg_restore: warning: x' >&2`,
  );
  dump = join(work, "b.dump");
  writeFileSync(dump, "not a real dump");
  const hash = spawnSync("sha256sum", [dump], { encoding: "utf8" }).stdout.split(" ")[0] ?? "";
  writeFileSync(`${dump}.sha256`, `${hash}  b.dump\n`);
});
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

const run = (mode: string) => {
  writeFileSync(calls, "");
  const r = spawnSync("bash", [restore, dump, "levyrail_recovered"], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      BACKUP_ALLOW_PLAINTEXT: "1",
      STUB_RESTORE: mode,
      TMPDIR: work,
    },
  });
  return { ...r, calls: readFileSync(calls, "utf8") };
};

describe("restore.sh on a server that lacks a group role", () => {
  it("names each missing role once, says what to do, drops the new database and fails", () => {
    const r = run("missing");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('role "levyrail_auth" does not exist');
    expect(r.stderr.match(/Missing role: .*levyrail_auth.*\n.*levyrail_worker/s)).not.toBeNull();
    expect(r.stderr).toContain("Create the four group roles first");
    expect(r.calls).toContain("createdb");
    expect(r.calls).toContain("dropdb"); // nothing half-made is left
    expect(r.stdout).not.toContain("Restored into new database");
  });

  it("on success it still shows the warnings and says it restored", () => {
    const r = run("ok");
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("pg_restore: warning: x");
    expect(r.stderr).not.toContain("Create the four group roles");
    expect(r.stdout).toContain("Restored into new database levyrail_recovered");
    expect(r.calls).not.toContain("dropdb");
  });
});

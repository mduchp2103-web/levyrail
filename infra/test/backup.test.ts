// Nightly backup (deploy spec §5, infra/backup/daily.sh): an encrypted dump reaches the remote, is
// checked there, and only then are old copies pruned; a failed upload or a copy that did not arrive
// stops the run before anything is deleted. REAL gpg and, for the dump cases, REAL PostgreSQL. The
// remote is a local directory behind a stand-in for rclone (infra/test/helpers/rclone-stub.sh): the
// real rclone is exercised by the first staging run (runbook). Dump cases need a pg_dump of the
// server's major version and are skipped, loudly, otherwise.
// Two-tenant data: N/A (the backup holds whatever the database holds; here two rows of a probe table).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const daily = resolve(root, "infra/backup/daily.sh");
const restore = resolve(root, "infra/backup/restore.sh");
const adminUrl = process.env.DATABASE_URL;

const major = (text: string | undefined, pattern: RegExp): string | undefined =>
  pattern.exec(text ?? "")?.[1];
const dumpMajor = major(
  spawnSync("pg_dump", ["--version"], { encoding: "utf8" }).stdout,
  /(\d+)\./,
);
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
const serverMajor =
  adminUrl === undefined
    ? undefined
    : major(
        spawnSync("psql", ["-XAt", "-c", "show server_version"], {
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "", ...libpq("postgres") },
        }).stdout,
        /^(\d+)/,
      );
// An older pg_dump refuses a newer server, so the dump cases need the same major version.
const dumpOk = dumpMajor !== undefined && dumpMajor === serverMajor;
if (adminUrl !== undefined && !dumpOk)
  console.warn(
    `backup dump cases SKIPPED: pg_dump ${String(dumpMajor)} cannot dump a server ${String(serverMajor)}; run them where the client matches (the backup image has the PostgreSQL 17 tools)`,
  );

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_bk_${suffix}`;
const restoredName = `levyrail_bkr_${suffix}`;
const work = mkdtempSync(join(tmpdir(), "levyrail-bk-"));
const stubBin = join(work, "bin");
const gnupg = join(work, "gnupg");
const remoteRoot = join(work, "remote");
const CANARY = `canary-${randomBytes(8).toString("hex")}`;

const sh = (cmd: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(cmd, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: work, ...env },
  });

function makeKey(home: string, uid: string): { fingerprint: string; publicKey: string } {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = { GNUPGHOME: home };
  const args = [
    "--batch",
    "--passphrase",
    "",
    "--quick-generate-key",
    uid,
    "default",
    "default",
    "never",
  ];
  if (sh("gpg", args, env).status !== 0) throw new Error("gpg key generation failed");
  const list = sh("gpg", ["--batch", "--with-colons", "--list-keys", uid], env).stdout;
  const fingerprint = /^fpr:::::::::([0-9A-F]{40}):$/m.exec(list)?.[1];
  if (fingerprint === undefined) throw new Error("no fingerprint");
  const publicKey = sh("gpg", ["--batch", "--armor", "--export", fingerprint], env).stdout;
  return { fingerprint, publicKey };
}
const mine = makeKey(gnupg, "levyrail backup test");
const other = makeKey(join(work, "gnupg-other"), "someone else");

const jobEnv = (over: Record<string, string> = {}): Record<string, string> => ({
  ...libpq(dbName),
  PATH: `${stubBin}:${process.env.PATH ?? ""}`,
  STUB_ROOT: remoteRoot,
  BACKUP_GPG_PUBLIC_KEY: mine.publicKey,
  BACKUP_GPG_RECIPIENT: mine.fingerprint,
  BACKUP_REMOTE: "stub:bucket",
  ...over,
});
const files = (dir: string): string[] => {
  try {
    return readdirSync(join(remoteRoot, "bucket", dir)).sort();
  } catch {
    return [];
  }
};
const backupsIn = (dir: string) => files(dir).filter((f) => f.endsWith(".dump.gpg"));
/** A fake older backup: only its name matters to retention. */
const seed = (dir: string, stamp: string) => {
  mkdirSync(join(remoteRoot, "bucket", dir), { recursive: true });
  for (const ext of [".dump.gpg", ".dump.gpg.sha256"])
    writeFileSync(join(remoteRoot, "bucket", dir, `levyrail-${stamp}-00000000${ext}`), "old");
};
/** n-th day counted from 1 Oct 2026, always before the real timestamp of a new backup. */
const stamp = (n: number) => {
  const d = new Date(Date.UTC(2026, 9, 1 + n));
  const p = (x: number) => String(x).padStart(2, "0");
  return `${String(d.getUTCFullYear())}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T020000Z`;
};

async function withAdmin<T>(database: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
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

beforeAll(() => {
  mkdirSync(stubBin, { recursive: true });
  mkdirSync(remoteRoot, { recursive: true });
  writeFileSync(
    join(stubBin, "rclone"),
    readFileSync(resolve(root, "infra/test/helpers/rclone-stub.sh")),
    {
      mode: 0o755,
    },
  );
});
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("daily.sh refuses a bad setup before any dump (real gpg, no database)", () => {
  it("plaintext allowed, a wrong or missing fingerprint, key or remote", () => {
    const bad: [Record<string, string>, RegExp][] = [
      [{ BACKUP_ALLOW_PLAINTEXT: "1" }, /BACKUP_ALLOW_PLAINTEXT must not be set/],
      [{ BACKUP_GPG_RECIPIENT: "not-a-fingerprint" }, /full 40-hex fingerprint/],
      [{ BACKUP_GPG_PUBLIC_KEY: "" }, /BACKUP_GPG_PUBLIC_KEY is required/],
      [{ BACKUP_GPG_PUBLIC_KEY: "garbage" }, /could not be imported/],
      [{ BACKUP_GPG_PUBLIC_KEY: other.publicKey }, /does not contain the fingerprint/],
      [{ BACKUP_GPG_RECIPIENT: other.fingerprint }, /does not contain the fingerprint/],
      [{ BACKUP_REMOTE: "" }, /BACKUP_REMOTE is required/],
      [{ BACKUP_KEEP_DAILY: "0" }, /positive integers/],
    ];
    for (const [over, pattern] of bad) {
      const run = sh("bash", [daily], jobEnv({ ...over, PGPASSWORD: CANARY }));
      expect([over, run.status]).toEqual([over, 1]);
      expect(run.stderr).toMatch(pattern);
      expect(run.stderr + run.stdout).not.toContain(CANARY);
      expect(files("daily")).toEqual([]);
    }
  });

  it("a private key pasted where the public key belongs", () => {
    const priv = sh("gpg", ["--batch", "--armor", "--export-secret-keys", mine.fingerprint], {
      GNUPGHOME: gnupg,
    }).stdout;
    expect(priv).toContain("PRIVATE KEY");
    const run = sh("bash", [daily], jobEnv({ BACKUP_GPG_PUBLIC_KEY: priv }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/a private key is present/);
    expect(run.stderr + run.stdout).not.toContain("PRIVATE KEY");
  });
});

describe.skipIf(!dumpOk)("daily.sh on a real database (real PostgreSQL, real gpg)", () => {
  beforeAll(async () => {
    await withAdmin("postgres", async (c) => {
      await c.query(
        `do $$ begin if not exists (select 1 from pg_roles where rolname = 'levyrail_app')
           then create role levyrail_app nologin nosuperuser nobypassrls; end if; end $$`,
      );
      await c.query(`create database ${dbName}`);
    });
    await withAdmin(dbName, (c) =>
      c.query(
        "create table t_probe (id int primary key, note text); insert into t_probe values (1, 'row-one'), (2, 'row-two')",
      ),
    );
  }, 60_000);
  afterAll(async () => {
    await withAdmin("postgres", async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop database if exists ${restoredName} with (force)`);
    });
  });

  it("uploads an encrypted dump and its checksum; only the private key restores it", async () => {
    const run = sh("bash", [daily], jobEnv());
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(run.stdout).toMatch(/^backup ok: levyrail-\d{8}T\d{6}Z-\w+\.dump\.gpg$/m);
    const name = backupsIn("daily")[0] ?? "";
    expect(files("daily")).toEqual([name, `${name}.sha256`].sort());
    const path = join(remoteRoot, "bucket", "daily", name);
    const archive = readFileSync(path);
    expect(archive.subarray(0, 5).toString("latin1")).not.toBe("PGDMP"); // not a plain dump
    expect(archive.includes(Buffer.from("row-one"))).toBe(false);
    const sum = sh("sha256sum", [path]).stdout.split(" ")[0] ?? "?";
    expect(readFileSync(`${path}.sha256`, "utf8")).toContain(sum);

    // The drill in miniature: the remote copy, the private key, restore.sh, the rows are back.
    const dir = join(work, "recovered");
    mkdirSync(dir, { recursive: true });
    for (const f of [name, `${name}.sha256`])
      writeFileSync(join(dir, f), readFileSync(join(remoteRoot, "bucket", "daily", f)));
    const back = sh("bash", [restore, join(dir, name), restoredName], {
      ...libpq("postgres"),
      GNUPGHOME: gnupg,
    });
    expect([back.status, back.stderr.slice(0, 200)]).toEqual([0, expect.any(String)]);
    const rows = await withAdmin(restoredName, (c) =>
      c.query<{ n: string }>("select count(*)::text as n from t_probe"),
    );
    expect(rows.rows[0]?.n).toBe("2");
    // Without the private key the same archive cannot be read.
    const wrong = sh("gpg", ["--batch", "--decrypt", path], {
      GNUPGHOME: join(work, "gnupg-other"),
    });
    expect(wrong.status).not.toBe(0);
  });

  it("keeps 14 daily and 8 weekly copies, both files of each, and never prunes the new one", () => {
    for (let i = 0; i < 16; i++) seed("daily", stamp(i));
    for (let i = 0; i < 9; i++) seed("weekly", stamp(i * 3));
    const run = sh("bash", [daily], jobEnv());
    expect([run.status, run.stderr]).toEqual([0, ""]);
    const newest = /backup ok: (\S+)/.exec(run.stdout)?.[1] ?? "?";
    expect(backupsIn("daily")).toHaveLength(14);
    expect(backupsIn("daily")).toContain(newest);
    expect(files("daily").filter((f) => f.endsWith(".sha256"))).toHaveLength(14);
    expect(backupsIn("weekly")).toHaveLength(8);
    // The oldest went, the newer ones stayed.
    expect(backupsIn("daily")).not.toContain(`levyrail-${stamp(0)}-00000000.dump.gpg`);
    expect(backupsIn("daily")).toContain(`levyrail-${stamp(15)}-00000000.dump.gpg`);
    expect(backupsIn("weekly")).not.toContain(`levyrail-${stamp(0)}-00000000.dump.gpg`);
    expect(backupsIn("weekly")).toContain(`levyrail-${stamp(24)}-00000000.dump.gpg`);
  });

  it("a failed upload fails the run before anything is deleted", () => {
    const before = files("daily");
    const run = sh("bash", [daily], jobEnv({ STUB_FAIL: "copyto" }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/upload of .* failed/);
    expect(files("daily")).toEqual(before);
    expect(files("weekly")).toHaveLength(16);
  });

  it("a copy that is not on the remote after the upload fails the run before pruning", () => {
    seed("daily", stamp(99)); // one more than the limit: pruning would have to delete something
    const before = backupsIn("daily").length;
    const run = sh("bash", [daily], jobEnv({ STUB_HIDE: "1" }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/is not on the remote after the upload/);
    // The new copy arrived (the stand-in hides only the listing) and nothing was deleted.
    expect(backupsIn("daily").length).toBe(before + 1);
  });

  it("never prints the database password, a key or a remote setting", () => {
    const password = libpq(dbName).PGPASSWORD ?? "";
    const run = sh("bash", [daily], jobEnv({ RCLONE_CONFIG_STUB_SECRET_ACCESS_KEY: CANARY }));
    const out = run.stdout + run.stderr;
    expect(out).not.toContain(CANARY);
    if (password !== "") expect(out).not.toContain(password);
    expect(out).not.toContain("BEGIN PGP");
  });
});

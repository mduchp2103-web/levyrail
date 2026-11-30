// Nightly backup (deploy spec §5, infra/backup/daily.sh): an encrypted dump reaches the remote, is
// checked there, and only then are old copies pruned; a failed upload or a copy that did not arrive
// stops the run before anything is deleted. REAL gpg and, for the dump cases, REAL PostgreSQL. The
// remote is a local directory behind a stand-in for rclone (infra/test/helpers/rclone-stub.sh): the
// real rclone is exercised by the first staging run (runbook): it cannot be installed here or in CI
// without a workflow change. Dump cases need a pg_dump of the server's major version and are
// skipped, loudly, otherwise.
// Two-tenant data: N/A (the backup holds whatever the database holds; here two rows of a probe table).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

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
  LEVYRAIL_ENV: "development", // the dump connection of this test database is not TLS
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
  for (const [name, source] of [
    ["rclone", "rclone-stub.sh"],
    ["date", "date-stub.sh"],
  ] as const)
    writeFileSync(
      join(stubBin, name),
      readFileSync(resolve(root, `infra/test/helpers/${source}`)),
      {
        mode: 0o755,
      },
    );
});
beforeEach(() => {
  rmSync(join(remoteRoot, "bucket"), { recursive: true, force: true });
  for (const f of readdirSync(remoteRoot)) rmSync(join(remoteRoot, f), { force: true });
});
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("daily.sh refuses a bad setup before any dump (real gpg, no database)", () => {
  it("plaintext allowed, a wrong or missing fingerprint, key or remote, retention below the floor", () => {
    const bad: [Record<string, string>, RegExp][] = [
      [{ BACKUP_ALLOW_PLAINTEXT: "1" }, /BACKUP_ALLOW_PLAINTEXT must not be set/],
      [{ BACKUP_GPG_RECIPIENT: "not-a-fingerprint" }, /full 40-hex fingerprint/],
      [{ BACKUP_GPG_PUBLIC_KEY: "" }, /BACKUP_GPG_PUBLIC_KEY is required/],
      [{ BACKUP_GPG_PUBLIC_KEY: "garbage" }, /could not be read/],
      [{ BACKUP_GPG_PUBLIC_KEY: other.publicKey }, /does not contain the fingerprint/],
      [{ BACKUP_GPG_RECIPIENT: other.fingerprint }, /does not contain the fingerprint/],
      [{ BACKUP_KEEP_DAILY: "0" }, /positive integers/],
      [{ BACKUP_KEEP_DAILY: "6" }, /at least 7/],
      [{ BACKUP_KEEP_WEEKLY: "3" }, /at least 4/],
      // The dump connection carries the owner's password: TLS, outside development.
      [{ LEVYRAIL_ENV: "production", PGSSLMODE: "prefer" }, /PGSSLMODE must be require/],
      [{ LEVYRAIL_ENV: "production" }, /PGSSLMODE must be require/],
      // A remote that rclone would take for a local directory is not an off-site copy.
      ...["", "/", "/tmp/x", "bucket", "stub:", "stub:/x", "stub: x", ":local:/tmp"].map(
        (remote): [Record<string, string>, RegExp] => [
          { BACKUP_REMOTE: remote },
          /BACKUP_REMOTE must be a named rclone remote/,
        ],
      ),
    ];
    for (const [over, pattern] of bad) {
      const run = sh("bash", [daily], jobEnv({ ...over, PGPASSWORD: CANARY }));
      expect([over, run.status]).toEqual([over, 1]);
      expect([over, run.stderr]).toEqual([over, expect.stringMatching(pattern)]);
      expect(run.stderr + run.stdout).not.toContain(CANARY);
      expect(files("daily")).toEqual([]);
    }
  });

  it("production with TLS required passes the start-up checks (the next refusal is the remote)", () => {
    const run = sh(
      "bash",
      [daily],
      jobEnv({ LEVYRAIL_ENV: "production", PGSSLMODE: "require", BACKUP_REMOTE: "bucket" }),
    );
    expect(run.stderr).toMatch(/BACKUP_REMOTE must be a named rclone remote/);
  });

  it("a private key pasted where the public key belongs, before anything is imported", () => {
    const priv = sh("gpg", ["--batch", "--armor", "--export-secret-keys", mine.fingerprint], {
      GNUPGHOME: gnupg,
    }).stdout;
    expect(priv).toContain("PRIVATE KEY");
    const run = sh("bash", [daily], jobEnv({ BACKUP_GPG_PUBLIC_KEY: priv }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/holds a private key/);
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
  const backupNames = (dir: string) => backupsIn(dir).map((f) => f.replace(".dump.gpg", ""));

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
    const run = sh("bash", [daily], jobEnv({ STUB_WEEKDAY: "3" }));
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

  it("the weekly copy is made on a Sunday (UTC) and on no other day", () => {
    const monday = sh("bash", [daily], jobEnv({ STUB_WEEKDAY: "1" }));
    expect([monday.status, monday.stderr]).toEqual([0, ""]);
    expect(files("weekly")).toEqual([]);
    const sunday = sh("bash", [daily], jobEnv({ STUB_WEEKDAY: "7" }));
    expect([sunday.status, sunday.stderr]).toEqual([0, ""]);
    const name = /backup ok: (\S+)/.exec(sunday.stdout)?.[1] ?? "?";
    expect(files("weekly")).toEqual([name, `${name}.sha256`].sort());
  });

  it("only touches names this job makes: foreign files are neither counted nor deleted", () => {
    for (let i = 0; i < 16; i++) seed("daily", stamp(i));
    for (const foreign of [
      "backup-before-migration.dump.gpg",
      "zzz.dump.gpg",
      "levyrail-notes.txt",
    ]) {
      mkdirSync(join(remoteRoot, "bucket", "daily"), { recursive: true });
      writeFileSync(join(remoteRoot, "bucket", "daily", foreign), "operator's file");
    }
    const run = sh("bash", [daily], jobEnv({ STUB_WEEKDAY: "3" }));
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(backupsIn("daily").filter((f) => f.startsWith("levyrail-"))).toHaveLength(14);
    for (const foreign of [
      "backup-before-migration.dump.gpg",
      "zzz.dump.gpg",
      "levyrail-notes.txt",
    ])
      expect(files("daily")).toContain(foreign);
  });

  it("a host clock that is behind never prunes the night's backup: the run stops and deletes nothing", () => {
    // Fourteen copies dated in the future: the new one, dated 1970, would be the 15th and be pruned.
    for (let i = 0; i < 14; i++) seed("daily", `2099${String(10 + i).padStart(2, "0")}01T020000Z`);
    const before = backupsIn("daily");
    const run = sh(
      "bash",
      [daily],
      jobEnv({ STUB_WEEKDAY: "3", STUB_TIMESTAMP: "19700101T000000Z" }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/the host clock is behind; nothing was pruned/);
    expect(run.stdout).not.toMatch(/backup ok/);
    // Nothing old was deleted, and the new copy is on the remote (the alert is the failed run).
    expect(before.every((f) => backupsIn("daily").includes(f))).toBe(true);
    expect(backupsIn("daily").some((f) => f.startsWith("levyrail-19700101"))).toBe(true);
  });

  it("a failed upload of the archive leaves nothing of the night on the remote and prunes nothing", () => {
    for (let i = 0; i < 16; i++) seed("daily", stamp(i));
    const before = files("daily");
    // The checksum goes first (call 1); the archive (call 2) fails.
    const run = sh("bash", [daily], jobEnv({ STUB_FAIL: "copyto", STUB_FAIL_NTH: "2" }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/upload of levyrail-.*\.dump\.gpg to daily failed/);
    expect(files("daily")).toEqual(before); // no orphaned checksum, no deletion
  });

  it("a failed upload of the checksum stops before the archive is sent", () => {
    const run = sh("bash", [daily], jobEnv({ STUB_FAIL: "copyto" }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/upload of levyrail-.*\.sha256 to daily failed/);
    expect(files("daily")).toEqual([]);
  });

  it("a copy that is cut short on the remote fails the run, is withdrawn, and prunes nothing", () => {
    for (let i = 0; i < 16; i++) seed("daily", stamp(i));
    const before = files("daily");
    const run = sh("bash", [daily], jobEnv({ STUB_TRUNCATE: "1" }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/after the upload, or its size differs/);
    expect(files("daily")).toEqual(before);
  });

  it("a copy that is not listed after the upload fails the run before pruning", () => {
    for (let i = 0; i < 16; i++) seed("daily", stamp(i));
    const before = files("daily");
    const run = sh("bash", [daily], jobEnv({ STUB_HIDE: "1" }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/after the upload, or its size differs/);
    expect(files("daily")).toEqual(before);
  });

  it("a Sunday copy is checked too: a cut-short weekly copy fails the run and is withdrawn", () => {
    seed("weekly", stamp(1));
    const before = files("weekly");
    // The daily upload is calls 1 and 2 of copyto; the weekly one is 3 and 4. Cut the weekly short.
    const run = sh("bash", [daily], jobEnv({ STUB_WEEKDAY: "7", STUB_TRUNCATE_FROM: "3" }));
    // (The stand-in truncates from the n-th copyto on, see rclone-stub.sh.)
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/in weekly after the upload, or its size differs/);
    expect(files("weekly")).toEqual(before);
  });

  it("never prints the database password, a key or a remote setting, and succeeds", () => {
    const password = libpq(dbName).PGPASSWORD ?? "";
    const run = sh(
      "bash",
      [daily],
      jobEnv({ STUB_WEEKDAY: "3", RCLONE_CONFIG_STUB_SECRET_ACCESS_KEY: CANARY }),
    );
    expect([run.status, run.stderr]).toEqual([0, ""]);
    const out = run.stdout + run.stderr;
    expect(out).not.toContain(CANARY);
    if (password !== "") expect(out).not.toContain(password);
    expect(out).not.toContain("BEGIN PGP");
    expect(backupNames("daily")).toHaveLength(1);
  });
});

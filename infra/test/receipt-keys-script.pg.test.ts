// REAL POSTGRES: infra/ops/receipt-keys.sh (ADR-018a §2.1, §2.6, §2.7; docs/runbook/receipt-signing-keys.md).
// The operator's way to add, list, retire and revoke the public row of a receipt signing key. The
// table is global (no tenant): the two-issuer case stands in for two deployments. What is proved:
// bad input is refused before the database is touched, every write is a call of an owner
// function (the runtime roles have no grant on them: migration 0114) and the output holds public
// values only, a seed pasted as a key is refused on this machine, a second key of an issuer is held to the 24-hour wait,
// retire and revoke ask for confirmation and are set once, hostile text is refused before psql starts, and the owner URL
// never reaches argv.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, generateKeyPairSync } from "node:crypto";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const pgx0 = { current: undefined as FreshPostgres | undefined };
const ownerUrl = () => {
  const u = pgx0.current?.adminPool.options.connectionString;
  if (u === undefined) throw new Error("no database");
  return u;
};
const rows = async <R extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
  (await pgx0.current?.adminPool.query<R>(text, params))?.rows ?? [];

const script = resolve(import.meta.dirname, "../ops/receipt-keys.sh");
const run = (args: string[], env: Record<string, string | undefined> = {}) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, MIGRATION_DATABASE_URL: ownerUrl(), ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

/** A fresh Ed25519 key: the raw public key as hex and its kid (ADR-018a §2.1). */
const newKey = () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { hex: raw.toString("hex"), kid: `lr-202612-${h}` };
};
const ISS_A = "https://api.one.example";
const ISS_B = "https://api.two.example";
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const count = async () =>
  Number((await rows<{ n: string }>("select count(*) as n from receipt_signing_keys"))[0]?.n);

describePg("receipt-keys.sh (real PostgreSQL, two issuers)", () => {
  beforeAll(async () => {
    pgx0.current = await freshPostgres();
  }, 180_000);
  afterAll(async () => {
    await pgx0.current?.close();
  });

  it("refuses bad input before it touches the database", async () => {
    const k = newKey();
    const before = await count();
    const KID = /KID must/;
    const bad: [string, string[], RegExp, Record<string, string | undefined>?][] = [
      ["no arguments", [], /Usage:/],
      ["unknown action", ["delete", k.kid], /Usage:/],
      ["list with an argument", ["list", "x"], /Usage:/],
      ["kid with a bad month", ["add", "lr-202613-12345678", k.hex, ISS_A], KID],
      ["kid in capitals", ["add", "lr-202612-ABCDEF12", k.hex, ISS_A], KID],
      [
        "injected kid",
        ["add", "lr-202612-12345678'; drop table receipt_signing_keys; --", k.hex, ISS_A],
        KID,
      ],
      ["short key", ["add", k.kid, k.hex.slice(2), ISS_A], /PUBLIC_KEY_HEX/],
      ["key in capitals", ["add", k.kid, k.hex.toUpperCase(), ISS_A], /PUBLIC_KEY_HEX/],
      ["http issuer", ["add", k.kid, k.hex, "http://api.one.example"], /ISSUER/],
      ["issuer with a path", ["add", k.kid, k.hex, `${ISS_A}/v1`], /ISSUER/],
      ["issuer with a slash", ["add", k.kid, k.hex, `${ISS_A}/`], /ISSUER/],
      ["bad time", ["add", k.kid, k.hex, ISS_A, "tomorrow"], /ACTIVATED_AT/],
      ["time without Z", ["add", k.kid, k.hex, ISS_A, "2026-12-20T10:00:00"], /ACTIVATED_AT/],
      ["too many arguments", ["add", k.kid, k.hex, ISS_A, "2026-12-20T10:00:00Z", "x"], /Usage:/],
      ["a seed pasted as the key", ["add", k.kid, newKey().hex, ISS_A], /does not match/],
      ["--yes on list", ["list", "--yes"], /Usage:/],
      ["--yes on add", ["add", k.kid, k.hex, ISS_A, "--yes"], /Usage:|ACTIVATED_AT/],
      ["retire without --yes, not a terminal", ["retire", k.kid], /cannot be undone/],
      ["revoke without --yes, not a terminal", ["revoke", k.kid, "lost"], /cannot be undone/],
      ["retire without kid", ["retire", "--yes"], /Usage:/],
      ["revoke without a reason", ["revoke", k.kid, "--yes"], /Usage:|reason must/],
      ["revoke with another reason", ["revoke", k.kid, "because", "--yes"], /reason must/],
      ["no owner url", ["list"], /is not set/, { MIGRATION_DATABASE_URL: "" }],
    ];
    for (const [name, args, message, env] of bad) {
      const r = run(args, env);
      expect(r.code, name).toBe(2);
      expect(r.out, name).toMatch(message);
    }
    expect(await count()).toBe(before);
  });

  it("adds the first key of an issuer at once, lists it, and prints only public values", async () => {
    const k = newKey();
    const r = run(["add", k.kid, k.hex, ISS_A]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(k.kid);
    expect(r.out).toContain(" active ");
    expect(r.out).toContain("add: done.");
    const stored = await rows<{ hex: string; issuer: string }>(
      "select encode(public_key, 'hex') as hex, issuer from receipt_signing_keys where kid = $1",
      [k.kid],
    );
    expect(stored).toEqual([{ hex: k.hex, issuer: ISS_A }]);
    const l = run(["list"]);
    expect(l.code, l.out).toBe(0);
    expect(l.out).toContain(k.kid);
    expect(l.out).toContain(ISS_A);
  });

  it("holds a second key of the same issuer to the 24-hour wait, and a key of another issuer is first of its own", async () => {
    const [second, early, other] = [newKey(), newKey(), newKey()];
    const now = Date.now();
    const tooSoon = run(["add", early.kid, early.hex, ISS_A, iso(now + 2 * HOUR)]);
    expect(tooSoon.code).not.toBe(0);
    expect(tooSoon.out).toMatch(/24 hours/);
    expect(await rows("select 1 from receipt_signing_keys where kid = $1", [early.kid])).toEqual(
      [],
    );
    const ok = run(["add", second.kid, second.hex, ISS_A, iso(now + 26 * HOUR)]);
    expect(ok.code, ok.out).toBe(0);
    const b = run(["add", other.kid, other.hex, ISS_B]);
    expect(b.code, b.out).toBe(0);
  });

  it("retires once and revokes once: a repeat changes nothing, another reason is refused, an unknown kid is an error", async () => {
    const k = newKey();
    expect(run(["add", k.kid, k.hex, "https://api.three.example"]).code).toBe(0);
    const cell = async (col: string) =>
      (
        await rows<{ v: string }>(
          `select ${col}::text as v from receipt_signing_keys where kid = $1`,
          [k.kid],
        )
      )[0]?.v;
    const first = run(["retire", k.kid, "--yes"]);
    expect(first.code, first.out).toBe(0);
    expect(first.out).toMatch(/target: .*\/levyrail_test_/);
    expect(first.out).toContain(" retired ");
    const at = await cell("retired_at");
    const again = run(["retire", k.kid, "--yes"]);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain("already retired");
    expect(await cell("retired_at")).toBe(at);
    const rev = run(["revoke", k.kid, "compromised", "--yes"]);
    expect(rev.code, rev.out).toBe(0);
    expect(rev.out).toContain(" revoked ");
    expect(rev.out).not.toContain("compromised");
    expect(await cell("revoke_reason")).toBe("compromised");
    const revokedAt = await cell("revoked_at");
    const same = run(["revoke", k.kid, "compromised", "--yes"]);
    expect(same.code, same.out).toBe(0);
    expect(same.out).toContain("already revoked");
    const other = run(["revoke", k.kid, "lost", "--yes"]);
    expect(other.code).toBe(1);
    expect(other.out).toMatch(/another reason/);
    expect(await cell("revoke_reason")).toBe("compromised");
    expect(await cell("revoked_at")).toBe(revokedAt);
    const unknown = run(["retire", "lr-202612-00000000", "--yes"]);
    expect(unknown.code).toBe(1);
    expect(unknown.out).toMatch(/unknown kid/);
  });

  it("a kid that does not match its key is refused on this machine and nothing is written", async () => {
    const [a, b] = [newKey(), newKey()];
    const before = await count();
    const mismatch = run(["add", a.kid, b.hex, "https://api.four.example"]);
    expect(mismatch.code).toBe(2);
    expect(mismatch.out).toMatch(/does not match/);
    expect(mismatch.out).not.toContain(b.hex);
    expect(await count()).toBe(before);
  });
});

// No database: a fake psql records what the script gives it. The owner URL is split into PG*
// variables, so its password is never on argv (any user of the machine can read argv with ps).
describe("receipt-keys.sh and the owner URL (fake psql)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rk-psql-"));
  const log = join(dir, "seen.txt");
  writeFileSync(
    join(dir, "psql"),
    `#!/usr/bin/env bash
{ printf 'argv=%s\\n' "$*"; printf 'pass=%s\\nhost=%s\\nssl=%s\\nurl=%s\\nsvc=%s\\naddr=%s\\nopts=%s\\npassfile=%s\\n' \\
  "$PGPASSWORD" "$PGHOST" "\${PGSSLMODE-unset}" "\${MIGRATION_DATABASE_URL-unset}" "\${PGSERVICE-unset}" "\${PGHOSTADDR-unset}" "\${PGOPTIONS-unset}" "\${PGPASSFILE-unset}"; } > ${JSON.stringify(log)}
cat > /dev/null
`,
  );
  chmodSync(join(dir, "psql"), 0o755);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (url: string, extra: Record<string, string> = {}) =>
    spawnSync("bash", [script, "list"], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH ?? ""}`, MIGRATION_DATABASE_URL: url, ...extra },
    });

  it("keeps the password and the URL off argv, and out of the child's environment variable of the URL", () => {
    const r = call("postgresql://own%40er:p%2Fw%3Ard%25@db.example.com:6543/app%5Fdb");
    expect(r.status, r.stderr).toBe(0);
    const seen = readFileSync(log, "utf8");
    expect(seen).toContain("pass=p/w:rd%\n");
    expect(seen).toContain("host=db.example.com\nssl=require\nurl=unset");
    const argv = seen.split("\n")[0] ?? "";
    for (const secret of ["p%2Fw", "p/w:rd", "own%40er", "db.example.com"])
      expect(argv, secret).not.toContain(secret);
  });

  it("this machine keeps the libpq default, and a URL it cannot split is refused without echo", () => {
    expect(call("postgres://u:pw@localhost/main").status).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("ssl=unset");
    const bad = call("postgres://u:secret-pw@h");
    expect(bad.status).toBe(2);
    expect(`${bad.stdout}${bad.stderr}`).not.toContain("secret-pw");
  });

  it("an inherited libpq variable cannot redirect the owner password", () => {
    const r = call("postgres://u:pw@db.example.com/main", {
      PGSERVICE: "evil",
      PGHOSTADDR: "203.0.113.9",
      PGOPTIONS: "-c search_path=evil",
      PGPASSFILE: "/tmp/evil",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(log, "utf8")).toContain(
      "svc=unset\naddr=unset\nopts=unset\npassfile=unset\n",
    );
  });

  it("off this machine the TLS mode may not be weaker than require, here it may", () => {
    for (const mode of ["disable", "allow", "prefer"]) {
      const r = call(`postgres://u:pw@db.example.com/main?sslmode=${mode}`);
      expect(r.status, mode).toBe(2);
      expect(r.stderr, mode).toMatch(/sslmode must be/);
    }
    expect(call("postgres://u:pw@db.example.com/main?sslmode=verify-full").status).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("ssl=verify-full");
    expect(call("postgres://u:pw@localhost/main?sslmode=disable").status).toBe(0);
  });

  it("refuses a malformed percent escape and %00 in the user, password or database", () => {
    for (const url of [
      "postgres://u%00x:pw@h/main",
      "postgres://u:p%00w@h/main",
      "postgres://u:pw@h/ma%00in",
      "postgres://u:p%zzw@h/main",
      "postgres://u:pw%4@h/main",
    ]) {
      const r = call(url);
      expect(r.status, url).toBe(2);
      expect(r.stderr, url).toMatch(/percent escape/);
    }
  });
});

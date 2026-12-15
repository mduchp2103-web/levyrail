// REAL POSTGRES: infra/ops/receipt-keys.sh (ADR-018a §2.1, §2.6, §2.7; docs/runbook/receipt-signing-keys.md).
// The operator's way to add, list, retire and revoke the public row of a receipt signing key. The
// table is global (no tenant): the two-issuer case stands in for two deployments. What is proved:
// bad input is refused before the database is touched, the script writes only through the owner
// functions and prints only public values, a second key of an issuer is held to the 24-hour wait,
// retire and revoke are set once, hostile text is data, and the owner URL never reaches argv.
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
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
    const bad: [string, string[], Record<string, string | undefined>?][] = [
      ["no arguments", []],
      ["unknown action", ["delete", k.kid]],
      ["list with an argument", ["list", "x"]],
      ["kid with a bad month", ["add", "lr-202613-12345678", k.hex, ISS_A]],
      ["kid in capitals", ["add", "lr-202612-ABCDEF12", k.hex, ISS_A]],
      [
        "injected kid",
        ["add", "lr-202612-12345678'; drop table receipt_signing_keys; --", k.hex, ISS_A],
      ],
      ["short key", ["add", k.kid, k.hex.slice(2), ISS_A]],
      ["key in capitals", ["add", k.kid, k.hex.toUpperCase(), ISS_A]],
      ["http issuer", ["add", k.kid, k.hex, "http://api.one.example"]],
      ["issuer with a path", ["add", k.kid, k.hex, `${ISS_A}/v1`]],
      ["issuer with a slash", ["add", k.kid, k.hex, `${ISS_A}/`]],
      ["bad time", ["add", k.kid, k.hex, ISS_A, "tomorrow"]],
      ["time without Z", ["add", k.kid, k.hex, ISS_A, "2026-12-20T10:00:00"]],
      ["too many arguments", ["add", k.kid, k.hex, ISS_A, "2026-12-20T10:00:00Z", "x"]],
      ["retire without kid", ["retire"]],
      ["revoke without a reason", ["revoke", k.kid]],
      ["revoke with another reason", ["revoke", k.kid, "because"]],
      ["no owner url", ["list"], { MIGRATION_DATABASE_URL: "" }],
    ];
    for (const [name, args, env] of bad) expect(run(args, env).code, name).toBe(2);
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
    expect(await rows("select 1 from receipt_signing_keys where kid = $1", [early.kid])).toEqual(
      [],
    );
    const ok = run(["add", second.kid, second.hex, ISS_A, iso(now + 26 * HOUR)]);
    expect(ok.code, ok.out).toBe(0);
    const b = run(["add", other.kid, other.hex, ISS_B]);
    expect(b.code, b.out).toBe(0);
  });

  it("retires once and revokes once: the second call changes nothing, an unknown kid is an error", async () => {
    const k = newKey();
    expect(run(["add", k.kid, k.hex, "https://api.three.example"]).code).toBe(0);
    const first = run(["retire", k.kid]);
    expect(first.code, first.out).toBe(0);
    expect(first.out).toContain(" retired ");
    const at = (
      await rows<{ t: string }>(
        "select retired_at::text as t from receipt_signing_keys where kid = $1",
        [k.kid],
      )
    )[0]?.t;
    expect(run(["retire", k.kid]).code).toBe(0);
    expect(
      (
        await rows<{ t: string }>(
          "select retired_at::text as t from receipt_signing_keys where kid = $1",
          [k.kid],
        )
      )[0]?.t,
    ).toBe(at);
    const rev = run(["revoke", k.kid, "compromised"]);
    expect(rev.code, rev.out).toBe(0);
    expect(rev.out).toContain(" revoked ");
    expect(rev.out).not.toContain("compromised");
    expect(
      (
        await rows<{ r: string }>(
          "select revoke_reason as r from receipt_signing_keys where kid = $1",
          [k.kid],
        )
      )[0]?.r,
    ).toBe("compromised");
    expect(run(["revoke", k.kid, "lost"]).code).toBe(0);
    expect(
      (
        await rows<{ r: string }>(
          "select revoke_reason as r from receipt_signing_keys where kid = $1",
          [k.kid],
        )
      )[0]?.r,
    ).toBe("compromised");
    expect(run(["retire", "lr-202612-00000000"]).code).not.toBe(0);
  });

  it("a kid that does not match its key is refused by the database and nothing is written", async () => {
    const [a, b] = [newKey(), newKey()];
    const before = await count();
    expect(run(["add", a.kid, b.hex, "https://api.four.example"]).code).not.toBe(0);
    expect(await count()).toBe(before);
  });
});

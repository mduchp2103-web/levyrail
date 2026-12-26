// REAL POSTGRES: `receipt-keys.sh revoke KID REASON [UNTRUSTED_FROM]` (ADR-023 §4.3 and §6, #1401): the time
// from which the private key may have been in other hands is given, refused or defaulted, said before the
// write, and shown by `list`. The table is global (no tenant); each key has an issuer of its own.
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const script = resolve(import.meta.dirname, "../ops/receipt-keys.sh");
const second = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

describePg("receipt-keys.sh revoke with untrusted_from (real PostgreSQL)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  }, 180_000);
  afterAll(async () => {
    await pgx.close();
  });

  const run = (...args: string[]) => {
    const r = spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, MIGRATION_DATABASE_URL: pgx.adminPool.options.connectionString },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  /** A key added two hours ago (the guard is off for the fixture only). */
  const add = async () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, `https://api.k${String(++n)}.example`]); // prettier-ignore
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query("update receipt_signing_keys set created_at = now() - interval '2 hours', activated_at = now() - interval '2 hours' where kid = $1", [kid]); // prettier-ignore
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
    return kid;
  };
  const times = async (kid: string) =>
    (
      await pgx.adminPool.query<{ c: Date; r: Date | null; u: Date | null }>(
        "select created_at c, revoked_at r, untrusted_from u from receipt_signing_keys where kid = $1",
        [kid],
      )
    ).rows[0];

  it("stores the time given and shows it; a second run changes nothing", async () => {
    const kid = await add();
    const at = second(new Date(Date.now() - 3_600_000));
    const r = run("revoke", kid, "compromised", at, "--yes");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`untrusted from: ${at}`);
    expect((await times(kid))?.u).toEqual(new Date(at));
    const line = run("list").out.split("\n").find((l) => l.startsWith(kid)) ?? ""; // prettier-ignore
    expect(line.split(" ").at(-1)).toBe(at);
    const again = run("revoke", kid, "compromised", second(new Date()), "--yes");
    expect([again.code, again.out.includes("nothing changed")]).toEqual([0, true]);
    expect(again.out).toContain("UNTRUSTED_FROM was not used");
    expect((await times(kid))?.u).toEqual(new Date(at));
  });

  it("without a time says what it takes: created_at, or for a lost key the revocation", async () => {
    const [leaked, lost] = [await add(), await add()];
    const r = run("revoke", leaked, "compromised", "--yes");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("untrusted from: the time the key was added");
    const t = await times(leaked);
    expect(t?.u).toEqual(t?.c);
    const l = run("revoke", lost, "lost", "--yes");
    expect(l.code, l.out).toBe(0);
    expect(l.out).toContain("untrusted from: the time of this revocation");
    const u = await times(lost);
    expect(u?.u).toEqual(u?.r);
  });

  it("refuses a time of another form, one for a lost key, and one outside the key's life; nothing is written", async () => {
    const kid = await add();
    const hour = 3_600_000;
    for (const [args, code, message] of [
      [["compromised", "yesterday"], 2, /UNTRUSTED_FROM must/],
      [["compromised", "2026-12-20T10:00:00"], 2, /UNTRUSTED_FROM must/],
      [["compromised", "2026-12-20T10:00:00Z", "x"], 2, /Usage:/],
      [["lost", second(new Date())], 2, /lost key takes no time/],
      [["other", second(new Date(Date.now() - 3 * hour))], 3, /before the key was added/],
      [["other", second(new Date(Date.now() + hour))], 3, /in the future/],
    ] as const) {
      const r = run("revoke", kid, ...args, "--yes");
      expect(r.code, r.out).toBe(code);
      expect(r.out).toMatch(message);
    }
    expect(await times(kid)).toMatchObject({ r: null, u: null });
  });
});

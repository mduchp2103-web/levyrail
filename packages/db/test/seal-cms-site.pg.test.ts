// REAL POSTGRES: #1234 step 2 (ADR-006 §2.2, 0104): the operator's sealing of a managed site's
// WordPress credential. Tenants A and B, two sites each. Each sealed row opens only for its own
// org, site and host and with the worker's key; a refused call writes nothing; no runtime role
// can store one; nothing printed contains the value; the value is never taken from argv.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type Db,
  cmsSiteSealBinding,
  cmsSiteSecretFor,
  cmsSites,
  openCmsSiteSecret,
  sealCmsSiteSecret,
  setCmsSiteSecret,
  withOrg,
} from "../src/index.js";
import {
  UNKNOWN_OR_NOT_SEALED,
  readCredential,
  runSealCli,
  sealCmsSiteCredential,
} from "../src/ops/seal-cms-site.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const KS = ["A", "B"] as const;
const key = { id: "k1", key: randomBytes(32) };
const KEY_ENV = { LEVYRAIL_CONNECTOR_SECRET_KEY: key.key.toString("base64") };
const VALUE = { A: "a-editor:a-pass word", B: "b-editor:b-password" } as const;
const SECRET = /a-editor|a-pass|b-editor|b-password|x-editor|x-password/;

describePg("sealing a managed site's credential (#1234 step 2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let admin: Db;
  const ten = {} as Record<K, Tenant & { second: string; url: string }>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    admin = pgx.admin;
    for (const k of KS) {
      const org = await createOrg(admin, k);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 1, org));
      const [s] = await admin
        .insert(cmsSites)
        .values({
          orgId: org,
          kind: "wordpress",
          baseUrl: `https://second-${k.toLowerCase()}.example:8443`,
          credentialRef: "WP_DEMO",
        })
        .returning();
      ten[k] = { ...t, second: s?.id ?? "", url: `https://${k.toLowerCase()}.example` };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await admin.execute(sql`delete from cms_site_secrets`);
  });

  const rows = async () =>
    (await queryRows<{ n: number }>(admin, sql`select count(*)::int as n from cms_site_secrets`))[0]
      ?.n;
  /** What the worker does: read under an org, open with the key and the row's binding. */
  const open = async (org: string, site: string, k = key) => {
    const r = await withOrg(pgx.worker, org, (tx) => cmsSiteSecretFor(tx, site));
    return r === null
      ? null
      : openCmsSiteSecret(
          k,
          cmsSiteSealBinding({ orgId: org, siteId: site, baseUrl: r.baseUrl }),
          r.sealed,
        );
  };

  it("each org's site opens to its own value, only under its own org and only with the key", async () => {
    for (const k of KS) {
      const s = await sealCmsSiteCredential(admin, key, ten[k].site, VALUE[k]);
      expect(s).toEqual({
        siteId: ten[k].site,
        orgId: ten[k].org,
        host: `${k.toLowerCase()}.example`,
        keyId: "k1",
      });
    }
    const second = await sealCmsSiteCredential(admin, key, ten.B.second, "x-editor:x-password");
    expect(second.host).toBe("second-b.example:8443");
    expect(await open(ten.A.org, ten.A.site)).toBe(VALUE.A);
    expect(await open(ten.B.org, ten.B.site)).toBe(VALUE.B);
    expect(await open(ten.B.org, ten.B.second)).toBe("x-editor:x-password");
    // Another org reads no row; another key does not open it; A's second site has none.
    expect(await open(ten.B.org, ten.A.site)).toBeNull();
    expect(await open(ten.A.org, ten.A.site, { id: "k1", key: randomBytes(32) })).toBeNull();
    expect(await open(ten.A.org, ten.A.second)).toBeNull();
  });

  it("sealing again replaces the site's row; the other sites keep theirs", async () => {
    await sealCmsSiteCredential(admin, key, ten.A.site, VALUE.A);
    await sealCmsSiteCredential(admin, key, ten.B.site, VALUE.B);
    await sealCmsSiteCredential(admin, key, ten.A.site, "x-editor:x-password");
    expect(await rows()).toBe(2);
    expect(await open(ten.A.org, ten.A.site)).toBe("x-editor:x-password");
    expect(await open(ten.B.org, ten.B.site)).toBe(VALUE.B);
  });

  it.each([
    ["no colon", "nocolon"],
    ["no user", ":password"],
    ["no password", "user:"],
    ["two lines", "user:pass\nword"],
    ["a tab", "user:pa\tss"],
    ["a C1 control", "user:pa\u0085ss"],
    ["a zero-width space", "user\u200b:pass"],
    ["a line separator", "user:pa\u2028ss"],
    ["too long", `user:${"p".repeat(5000)}`],
  ])("a credential with %s is refused and nothing is written", async (_what, value) => {
    await expect(sealCmsSiteCredential(admin, key, ten.A.site, value)).rejects.toMatchObject({
      name: "SealUsageError",
    });
    expect(await rows()).toBe(0);
  });

  it("an unknown site, or a site id that is not a uuid, is refused and nothing is written", async () => {
    await expect(
      sealCmsSiteCredential(admin, key, "00000000-0000-4000-8000-000000000000", VALUE.A),
    ).rejects.toMatchObject({ name: "SealUsageError", message: "no such site" });
    await expect(sealCmsSiteCredential(admin, key, "WP_DEMO", VALUE.A)).rejects.toMatchObject({
      name: "SealUsageError",
    });
    expect(await rows()).toBe(0);
  });

  it("neither runtime role can store a site credential, even under the site's own org (only the owner)", async () => {
    const sealed = sealCmsSiteSecret(
      key,
      cmsSiteSealBinding({ orgId: ten.A.org, siteId: ten.A.site, baseUrl: ten.A.url }),
      VALUE.A,
    );
    const code = async (p: Promise<unknown>) => {
      const e = await p.then(
        () => null,
        (x: unknown) => x,
      );
      let c: unknown;
      for (let x: unknown = e; x instanceof Error && c === undefined; x = x.cause)
        c = (x as { code?: unknown }).code;
      return c;
    };
    for (const db of [pgx.app, pgx.worker]) {
      expect(await code(setCmsSiteSecret(db, ten.A.site, sealed))).toBe("42501");
      expect(
        await code(withOrg(db, ten.A.org, (tx) => setCmsSiteSecret(tx, ten.A.site, sealed))),
      ).toBe("42501");
    }
    expect(await rows()).toBe(0);
  });

  it("a value that does not read back is rolled back: the site keeps its row and value", async () => {
    await sealCmsSiteCredential(admin, key, ten.A.site, VALUE.A);
    // Between the write and the read-back the row is replaced by a value sealed for another
    // site (cms_sites is append-only, so the binding itself cannot move): it would not open.
    const foreign = sealCmsSiteSecret(
      key,
      cmsSiteSealBinding({ orgId: ten.B.org, siteId: ten.B.site, baseUrl: ten.B.url }),
      VALUE.B,
    );
    const moved = (tx: Db) => setCmsSiteSecret(tx, ten.A.site, foreign).then(() => undefined);
    await expect(
      sealCmsSiteCredential(admin, key, ten.A.site, "x-editor:x-password", moved),
    ).rejects.toMatchObject({ name: "SealReadBackError" });
    expect(await open(ten.A.org, ten.A.site)).toBe(VALUE.A);
    expect(await rows()).toBe(1);
  });

  it("a password with ':' is kept whole; one CRLF line end is cut; a BOM is refused", async () => {
    expect((await cli([ten.A.site], "a-editor:a-pass:word\r\n")).code).toBe(0);
    expect(await open(ten.A.org, ten.A.site)).toBe("a-editor:a-pass:word");
    const bom = await cli([ten.B.site], `\uFEFF${VALUE.B}`);
    expect(bom).toEqual({
      code: 2,
      out: [],
      err: [
        "the credential must be one line without control, invisible or byte order mark characters",
      ],
    });
    expect(await open(ten.B.org, ten.B.site)).toBeNull();
  });

  it("stdin: a terminal is refused before reading; invalid UTF-8 is refused; a pipe is read whole", async () => {
    let read = false;
    const tty = {
      isTTY: true,
      [Symbol.asyncIterator]: () => {
        read = true;
        return Readable.from([Buffer.from(VALUE.A)])[Symbol.asyncIterator]();
      },
    };
    await expect(readCredential(tty)).rejects.toMatchObject({ name: "SealUsageError" });
    expect(read).toBe(false);
    const pipe = (...parts: Buffer[]) => Readable.from(parts);
    await expect(readCredential(pipe(Buffer.from([0x61, 0x3a, 0xff, 0x62])))).rejects.toThrow(
      "the credential is not valid UTF-8",
    );
    const é = Buffer.from("u:pé", "utf8");
    expect(await readCredential(pipe(é.subarray(0, 4), é.subarray(4)))).toBe("u:pé");
  });

  it("CLI: a database error → exit 1 with fixed text, no value", async () => {
    const out: string[] = [];
    const broken = {
      execute: () => Promise.reject(new Error(`boom ${VALUE.A}`)),
    } as unknown as Db;
    const code = await runSealCli({
      argv: [ten.A.site],
      env: KEY_ENV,
      stdin: () => Promise.resolve(VALUE.A),
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      owner: broken,
    });
    expect(code).toBe(1);
    expect(out).toEqual([UNKNOWN_OR_NOT_SEALED]);
  });

  it("CLI: an error while reading stdin → exit 1 with fixed text, no value", async () => {
    const out: string[] = [];
    const code = await runSealCli({
      argv: [ten.A.site],
      env: KEY_ENV,
      stdin: () => Promise.reject(new Error(`read failed near ${VALUE.A}`)),
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      owner: admin,
    });
    expect({ code, out }).toEqual({ code: 1, out: [UNKNOWN_OR_NOT_SEALED] });
    expect(await rows()).toBe(0);
  });

  const cli = (argv: string[], stdin: string, env: Record<string, string> = KEY_ENV) => {
    const out: string[] = [];
    const err: string[] = [];
    return runSealCli({
      argv,
      env,
      stdin: () => Promise.resolve(stdin),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      owner: admin,
    }).then((code) => ({ code, out, err }));
  };

  it("CLI: seals from stdin (one line end cut) and prints ids, host and key id only", async () => {
    const r = await cli([ten.A.site], `${VALUE.A}\n`);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([`sealed site=${ten.A.site} org=${ten.A.org} host=a.example key=k1`]);
    expect(r.err).toEqual([]);
    expect(await open(ten.A.org, ten.A.site)).toBe(VALUE.A);
  });

  it("CLI: a credential given as an argument is refused before anything is read or written", async () => {
    let read = false;
    const code = await runSealCli({
      argv: [ten.A.site, VALUE.A],
      env: KEY_ENV,
      stdin: () => {
        read = true;
        return Promise.resolve(VALUE.A);
      },
      out: () => undefined,
      err: (l) => {
        expect(l).not.toMatch(SECRET);
      },
      owner: admin,
    });
    expect({ code, read }).toEqual({ code: 2, read: false });
    expect(await rows()).toBe(0);
  });

  it.each([
    ["no key", {}, 2],
    ["a key that is not 32 bytes", { LEVYRAIL_CONNECTOR_SECRET_KEY: "c2hvcnQ=" }, 2],
  ] as const)("CLI: %s → exit %i, nothing written, no value printed", async (_w, env, want) => {
    const r = await cli([ten.A.site], VALUE.A, env);
    expect(r.code).toBe(want);
    expect([...r.out, ...r.err].join("\n")).not.toMatch(SECRET);
    expect(await rows()).toBe(0);
  });

  it("CLI: a bad credential or unknown site → exit 2 with a fixed message, no value", async () => {
    for (const [argv, stdin] of [
      [[ten.A.site], "b-editor-only"],
      [["00000000-0000-4000-8000-000000000000"], VALUE.B],
    ] as const) {
      const r = await cli([...argv], stdin);
      expect(r.code).toBe(2);
      expect([...r.out, ...r.err].join("\n")).not.toMatch(SECRET);
    }
    expect(await rows()).toBe(0);
  });

  it("CLI as a process: stdin in, a secret-free line out, exit 0; an argv credential exits 2", async () => {
    const script = fileURLToPath(new URL("../src/ops/seal-cms-site.ts", import.meta.url));
    const [db] = await queryRows<{ name: string }>(admin, sql`select current_database() as name`);
    const dbUrl = new URL(process.env.DATABASE_URL ?? "");
    dbUrl.pathname = `/${db?.name ?? ""}`;
    const env = { ...process.env, ...KEY_ENV, MIGRATION_DATABASE_URL: dbUrl.toString() };
    const run = (args: string[], input: string) =>
      spawnSync("pnpm", ["exec", "tsx", script, ...args], { input, env, encoding: "utf8" });
    const ok = run([ten.B.second], `${VALUE.B}\n`);
    expect({ status: ok.status, out: ok.stdout.trim() }).toEqual({
      status: 0,
      out: `sealed site=${ten.B.second} org=${ten.B.org} host=second-b.example:8443 key=k1`,
    });
    expect(`${ok.stdout}${ok.stderr}`).not.toMatch(SECRET);
    expect(await open(ten.B.org, ten.B.second)).toBe(VALUE.B);
    // Through a symlink in a directory whose name has a space: still the program.
    const dir = mkdtempSync(join(tmpdir(), "seal dir "));
    try {
      symlinkSync(script, join(dir, "seal.ts"));
      const viaLink = spawnSync("pnpm", ["exec", "tsx", join(dir, "seal.ts"), ten.B.site], {
        input: VALUE.B,
        env,
        encoding: "utf8",
      });
      expect({ status: viaLink.status, out: viaLink.stdout.trim() }).toEqual({
        status: 0,
        out: `sealed site=${ten.B.site} org=${ten.B.org} host=b.example key=k1`,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const bad = run([ten.A.site, VALUE.A], "");
    expect(bad.status).toBe(2);
    expect(`${bad.stdout}${bad.stderr}`).not.toMatch(SECRET);
    expect(await open(ten.A.org, ten.A.site)).toBeNull();
  }, 60_000);
});

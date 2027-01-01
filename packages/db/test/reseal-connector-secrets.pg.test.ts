// REAL POSTGRES: ADR-040 §3, the command that seals every stored secret again under the current key.
// Two orgs, each with two CMS sites, two connector accounts, a Slack installation and a pending secret.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type ConnectorKey,
  type ConnectorProvider,
  type SealedSecret,
  cmsSiteSealBinding,
  openCmsSiteSecret,
  openConnectorSecret,
  openSlackInstallationSecret,
  sealCmsSiteSecret,
  sealConnectorSecret,
  sealSlackInstallationSecret,
} from "../src/index.js";
import {
  KEY_NOT_PROVEN,
  type ResealOptions,
  ownerPool,
  resealConnectorSecrets,
  runResealCli,
} from "../src/ops/reseal-connector-secrets.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const OLD = { id: "k1", key: randomBytes(32) };
const NEW = { id: "2027-01", key: randomBytes(32) };
const BOTH: ConnectorKey = { ...NEW, secondary: OLD };
const K = "LEVYRAIL_CONNECTOR_SECRET_KEY";
const ENV = {
  [K]: NEW.key.toString("base64"),
  [`${K}_ID`]: NEW.id,
  [`${K}_SECONDARY`]: OLD.key.toString("base64"),
  [`${K}_SECONDARY_ID`]: OLD.id,
};
const TABLES = {
  cms_site_secrets: "site_id",
  connector_secrets: "account_id",
  slack_installation_secrets: "installation_id",
  connector_pending_secrets: "flow_id",
} as const;
type Table = keyof typeof TABLES;

/** One sealed row of the test: how it opens with its own binding, or with another one. */
interface Sealed {
  readonly table: Table;
  readonly id: string;
  readonly org: string;
  readonly secret: string;
  readonly seal: (k: ConnectorKey, secret?: string) => SealedSecret;

  readonly open: (k: ConnectorKey, s: SealedSecret) => string | null;
  /** With another org, another row, and another host or team. */
  readonly openOthers: (k: ConnectorKey, s: SealedSecret) => (string | null)[];
}

describePg("re-sealing the stored secrets (ADR-040, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs: DelegatedTenant[] = [];
  const all: Sealed[] = [];
  const admin = <T = Record<string, unknown>>(q: SQL) => queryRows<T>(pgx.admin, q);
  /** Setup only: rows without their flows and guards. */
  const raw = (q: SQL) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = 'replica'`);
      await tx.execute(q);
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"]) orgs.push(await delegatedTenant(pgx, `Rs${k}`, 1_000_000n));
    const uuid = async () => (await admin<{ id: string }>(sql`select gen_random_uuid()::text as id`))[0]?.id ?? ""; // prettier-ignore
    for (const [i, t] of orgs.entries()) {
      const other = orgs[1 - i]?.org ?? "";
      const [s1, s2, c1, c2, sl, flow] = [await uuid(), await uuid(), await uuid(), await uuid(), await uuid(), await uuid()]; // prettier-ignore
      const sites = [
        [s1, `https://one-${String(i)}.example`],
        [s2, `https://two-${String(i)}.example:8443`],
      ] as const;
      for (const [id, url] of sites) {
        await raw(sql`insert into cms_sites (id, org_id, kind, base_url, credential_ref)
          values (${id}::uuid, ${t.org}::uuid, 'wordpress', ${url}, 'WP_DEMO')`);
        const b = cmsSiteSealBinding({ orgId: t.org, siteId: id, baseUrl: url });
        all.push({
          table: "cms_site_secrets",
          id,
          org: t.org,
          secret: `editor:plain-site-${id}`,
          seal: (key, v = `editor:plain-site-${id}`) => sealCmsSiteSecret(key, b, v),
          open: (key, s) => openCmsSiteSecret(key, b, s),
          openOthers: (key, s) => [
            openCmsSiteSecret(key, { ...b, orgId: other }, s),
            openCmsSiteSecret(key, { ...b, siteId: id === s1 ? s2 : s1 }, s),
            openCmsSiteSecret(key, { ...b, host: "moved.example" }, s),
          ],
        });
      }
      const accounts: [string, ConnectorProvider, string | null][] = [
        [c1, "stripe", null],
        [c2, "shopify", `shop-${String(i)}.myshopify.com`],
      ];
      for (const [id, provider, host] of accounts) {
        await raw(sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Main', ${host}, ${`connector/${id}`}, ${t.user}::uuid)`);
        const b = { orgId: t.org, accountId: id, provider, host };
        all.push({
          table: "connector_secrets",
          id,
          org: t.org,
          secret: `plain-connector-${id}`,
          seal: (key, v = `plain-connector-${id}`) => sealConnectorSecret(key, b, v),
          open: (key, s) => openConnectorSecret(key, b, s),
          openOthers: (key, s) => [
            openConnectorSecret(key, { ...b, orgId: other }, s),
            openConnectorSecret(key, { ...b, accountId: id === c1 ? c2 : c1 }, s),
            openConnectorSecret(key, { ...b, host: "moved.myshopify.com" }, s),
          ],
        });
      }
      await raw(sql`insert into slack_installations (id, org_id, team_id, credential_ref, installed_by_user_id, installed_at)
        values (${sl}::uuid, ${t.org}::uuid, ${`T0RS${String(i)}`}, ${`slack-installation/${sl}`}, ${t.user}::uuid, now())`);
      const b = { orgId: t.org, installationId: sl, teamId: `T0RS${String(i)}` };
      all.push({
        table: "slack_installation_secrets",
        id: sl,
        org: t.org,
        secret: `plain-slack-${sl}`,
        seal: (key, v = `plain-slack-${sl}`) => sealSlackInstallationSecret(key, b, v),
        open: (key, s) => openSlackInstallationSecret(key, b, s),
        openOthers: (key, s) => [
          openSlackInstallationSecret(key, { ...b, orgId: other }, s),
          openSlackInstallationSecret(key, { ...b, installationId: s1 }, s),
          openSlackInstallationSecret(key, { ...b, teamId: "T0OTHER" }, s),
        ],
      });
      const p = { orgId: t.org, accountId: flow, provider: "woocommerce", host: "pending:x" } as const; // prettier-ignore
      all.push({
        table: "connector_pending_secrets",
        id: flow,
        org: t.org,
        secret: `plain-pending-${flow}`,
        seal: (key, v = `plain-pending-${flow}`) => sealConnectorSecret(key, p, v),
        open: (key, s) => openConnectorSecret(key, p, s),
        openOthers: () => [],
      });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const put = (r: Sealed, s: SealedSecret) =>
    raw(sql`insert into ${sql.identifier(r.table)} (${sql.identifier(TABLES[r.table])}, org_id, key_id, nonce, ciphertext)
      values (${r.id}::uuid, ${r.org}::uuid, ${s.keyId}, ${Buffer.from(s.nonce)}, ${Buffer.from(s.ciphertext)})`);
  const drop = (r: Sealed) =>
    raw(sql`delete from ${sql.identifier(r.table)} where ${sql.identifier(TABLES[r.table])} = ${r.id}::uuid`); // prettier-ignore
  const get = async (r: Sealed): Promise<SealedSecret | null> => {
    const [x] = await admin<{ key_id: string; nonce: Buffer; ciphertext: Buffer }>(
      sql`select key_id, nonce, ciphertext from ${sql.identifier(r.table)} where ${sql.identifier(TABLES[r.table])} = ${r.id}::uuid`,
    );
    return x === undefined ? null : { keyId: x.key_id, nonce: x.nonce, ciphertext: x.ciphertext };
  };
  const bytes = async () => JSON.stringify(await Promise.all(all.map(get)));
  /** The rows the command writes; the pending ones are only counted. */
  const stored = () => all.filter((r) => r.table !== "connector_pending_secrets");
  const at = (i: number): Sealed => {
    const r = stored()[i];
    if (r === undefined) throw new Error("no such row");
    return r;
  };
  const run = (o: ResealOptions = {}, key = BOTH) => resealConnectorSecrets(pgx.admin, key, o);
  const cli = async (argv: string[] = [], env: Record<string, string> = ENV) => {
    const [out, err]: [string[], string[]] = [[], []];
    const code = await runResealCli({
      argv,
      env,
      owner: pgx.admin,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  /** The state of step 3: everything under the old key, but one secret a service made since step 2. */
  beforeEach(async () => {
    for (const r of all) {
      await drop(r);
      await put(r, r.seal(OLD));
    }
    await drop(at(0));
    await put(at(0), at(0).seal(NEW));
  });
  const dropPending = async () => {
    for (const r of all) if (r.table === "connector_pending_secrets") await drop(r);
  };

  it("every row opens with the new key alone, for its own binding only; pending rows are counted", async () => {
    const pending = all.filter((r) => r.table === "connector_pending_secrets");
    const before = JSON.stringify(await Promise.all(pending.map(get)));
    for (const r of stored()) {
      const s = await get(r);
      if (s !== null) expect(r.openOthers(BOTH, s)).toEqual([null, null, null]);
    }
    const first = await cli();
    expect(first.out.split("\n")[0]).toBe("current key id=2027-01 secondary key id=k1");
    expect(first.code).toBe(1);
    expect(first.out).toContain("cms_site_secrets: re-sealed=3 already current=1 changed meanwhile=0 does not open=0 not written=0 unknown key id=0"); // prettier-ignore
    expect(first.out).toContain("connector_secrets: re-sealed=4");
    expect(first.out).toContain("slack_installation_secrets: re-sealed=2");
    expect(first.out).toContain("connector_pending_secrets: not under the current key=2");
    expect(first.out).toContain("not finished");
    for (const r of stored()) {
      const s = await get(r);
      if (s === null) throw new Error("a row is gone");
      expect(s.keyId).toBe(NEW.id);
      expect(r.open(NEW, s)).toBe(r.secret);
      // the id alone was not changed: the old key under the new id opens nothing
      expect(r.open({ id: NEW.id, key: OLD.key }, s)).toBeNull();
      expect(r.openOthers(BOTH, s)).toEqual([null, null, null]);
    }
    expect(JSON.stringify(await Promise.all(pending.map(get)))).toBe(before);

    // the pending ones leave by themselves; a second run finishes and changes no byte
    await dropPending();
    const done = await bytes();
    const second = await cli();
    expect([second.code, second.out.includes("finished: every row")]).toEqual([0, true]);
    expect(await bytes()).toBe(done);
  });

  it("the dry run opens every row, writes nothing and gives the counts", async () => {
    const before = await bytes();
    const r = await cli(["--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("connector_secrets: to re-seal=4 already current=0");
    expect(r.err).toBe("");
    expect(await bytes()).toBe(before);
  });

  it("a wrong current key of the right form writes nothing and says why", async () => {
    const wrong = { ...ENV, [K]: randomBytes(32).toString("base64") };
    const before = await bytes();
    for (const argv of [[], ["--dry-run"]]) {
      const r = await cli(argv, wrong);
      expect([r.code, r.err]).toEqual([1, KEY_NOT_PROVEN]);
      expect(r.out).toContain(`cms_site_secrets: does not open ${at(0).id}`);
    }
    // nor without any secret a service made under the new key
    await drop(at(0));
    await put(at(0), at(0).seal(OLD));
    const r = await cli();
    expect([r.code, r.err]).toEqual([1, KEY_NOT_PROVEN]);
    await drop(at(0));
    await put(at(0), at(0).seal(NEW));
    expect(await admin(sql`select 1 from connector_secrets where key_id <> 'k1'`)).toEqual([]);
    expect((await get(at(1)))?.keyId).toBe((JSON.parse(before) as { keyId: string }[])[1]?.keyId);
  });

  it.each([
    ["new", NEW],
    // the same key id as the row that was read: only its nonce and bytes tell the two apart
    ["old", OLD],
  ])(
    "a secret replaced (under the %s key) or deleted between the read and the write is neither overwritten nor brought back",
    async (_, by) => {
      const [replaced, gone] = [at(2), at(4)];
      const fresh = replaced.seal(by, "plain-fresh");
      const r = await run({
        beforeWrite: async (_, id) => {
          if (id === gone.id) await drop(gone);
          if (id !== replaced.id) return;
          await drop(replaced);
          await put(replaced, fresh);
        },
      });
      expect(r.tables["connector_secrets"]?.changed).toBe(
        [replaced, gone].filter((x) => x.table === "connector_secrets").length,
      );
      expect(await get(gone)).toBeNull();
      const now = await get(replaced);
      expect(now?.keyId).toBe(by.id);
      expect(now === null ? null : replaced.open(by, now)).toBe("plain-fresh");
    },
  );

  it("a failed read-back rolls back that row only, and the next run finishes it", async () => {
    await dropPending();
    const bad = at(3);
    const before = await get(bad);
    const r = await run({
      beforeReadBack: async (tx, _, id) => {
        if (id === bad.id)
          await tx.execute(
            sql`update ${sql.identifier(bad.table)} set nonce = ${randomBytes(12)} where ${sql.identifier(TABLES[bad.table])} = ${id}::uuid`,
          );
      },
    });
    expect(r.done).toBe(false);
    expect(r.tables[bad.table]).toMatchObject({ failed: [], notWritten: [bad.id] });
    expect(await get(bad)).toEqual(before);
    for (const x of stored()) if (x.id !== bad.id) expect((await get(x))?.keyId).toBe(NEW.id);
    expect((await run()).done).toBe(true);
  });

  it("a connection that dies inside a row's transaction leaves every row openable with both keys", async () => {
    await dropPending();
    const hit = at(6);
    // the program's own connection, to this test's database
    const [d] = await admin<{ name: string }>(sql`select current_database() as name`);
    const url = new URL(process.env["DATABASE_URL"] ?? "");
    url.pathname = `/${d?.name ?? ""}`;
    const pool = ownerPool(url.href);
    const r = await resealConnectorSecrets(drizzle(pool), BOTH, {
      beforeReadBack: async (tx, _, id) => {
        if (id === hit.id) await tx.execute(sql`select pg_terminate_backend(pg_backend_pid())`);
      },
    });
    await pool.end();
    expect(r.tables[hit.table]).toMatchObject({ failed: [], notWritten: [hit.id] });
    for (const x of stored()) {
      const s = await get(x);
      expect(s === null ? null : x.open(BOTH, s)).toBe(x.secret);
    }
    expect((await run()).done).toBe(true);
  });

  it("a corrupt row and a row of a third id are listed by id, and the exit stays non-zero", async () => {
    await dropPending();
    const [corrupt, third, rotten] = [at(1), at(2), at(7)];
    const s = corrupt.seal(OLD);
    const bent = Buffer.from(s.ciphertext);
    bent[0] = (bent[0] ?? 0) ^ 1;
    await drop(corrupt);
    await put(corrupt, { ...s, ciphertext: bent });
    await drop(third);
    await put(third, third.seal({ id: "k9", key: randomBytes(32) }));
    // under the current id, and no key opens it
    await drop(rotten);
    await put(rotten, rotten.seal({ id: NEW.id, key: randomBytes(32) }));
    const r = await cli();
    expect(r.code).toBe(1);
    for (const line of [
      `${corrupt.table}: does not open ${corrupt.id}`,
      `${third.table}: unknown key id ${third.id}`,
      `${rotten.table}: does not open ${rotten.id}`,
    ])
      expect(r.out).toContain(line);
    // the others are done
    const left = [corrupt.id, third.id, rotten.id];
    for (const x of stored()) if (!left.includes(x.id)) expect((await get(x))?.keyId).toBe(NEW.id);
  });

  it("refuses an argument, a missing key and a set that could not work; no output has a secret or a key", async () => {
    const printed: string[] = [];
    for (const [argv, env] of [
      [["--key=abc"], ENV],
      [[], {}],
      [[], { ...ENV, [`${K}_SECONDARY_ID`]: NEW.id }],
    ] as [string[], Record<string, string>][]) {
      const r = await cli(argv, env);
      expect(r.code).toBe(2);
      printed.push(r.out, r.err);
    }
    for (const argv of [["--dry-run"], []]) {
      const r = await cli(argv);
      printed.push(r.out, r.err);
    }
    const text = printed.join("\n");
    for (const v of [
      "plain-",
      "editor:",
      "abc",
      ...Object.values(ENV).filter((x) => x.length > 20),
    ])
      expect(text).not.toContain(v);
  });

  it("the runtime roles still cannot write a sealed secret", async () => {
    for (const r of [
      at(1),
      at(2),
      at(4),
      ...all.filter((x) => x.table.endsWith("pending_secrets")),
    ])
      for (const db of [pgx.app, pgx.worker])
        await expectDbError(
          db.execute(sql`update ${sql.identifier(r.table)} set key_id = 'x'`),
          /permission denied/,
        );
  });

  it("runs as a program, and a database it cannot reach gives one fixed line", () => {
    const script = fileURLToPath(
      new URL("../src/ops/reseal-connector-secrets.ts", import.meta.url),
    );
    const r = spawnSync("pnpm", ["exec", "tsx", script], {
      env: { ...process.env, ...ENV, MIGRATION_DATABASE_URL: "postgres://x:hunter2@127.0.0.1:1/none" }, // prettier-ignore
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("stopped: database error");
    expect(r.stdout + r.stderr).not.toContain("hunter2");
  });
});

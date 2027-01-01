// ADR-040 §2.6: seals every stored connector, CMS site and Slack secret again under the current key,
// so that the old key can be removed. Run by a person at step 3 of the rollout (§2.5), never in CI and
// never as a job of the worker. Run it with --dry-run first: that opens every row and writes nothing.
//
//   MIGRATION_DATABASE_URL=… \
//   LEVYRAIL_CONNECTOR_SECRET_KEY=… LEVYRAIL_CONNECTOR_SECRET_KEY_ID=… \
//   LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY=… LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY_ID=… \
//     pnpm exec tsx packages/db/src/ops/reseal-connector-secrets.ts [--dry-run]
//
// It prints counts and row ids only. Exit 0: no row of the four tables needs another key than the
// current one. Exit 1: not finished, and running it again is safe. Exit 2: nothing was read.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  type ConnectorKey,
  ConnectorKeyError,
  cmsSiteSealBinding,
  connectorKeyFromEnv,
  openCmsSiteSecret,
  openConnectorSecret,
  openSlackInstallationSecret,
  sealCmsSiteSecret,
  sealConnectorSecret,
  sealSlackInstallationSecret,
} from "../actions/connector-seal.js";
import type { SealedSecret } from "../actions/connectors.js";
import type { Db } from "../db.js";
import * as schema from "../schema.js";
import type { ConnectorProvider } from "../schema.js";
import { createPinnedPool } from "../session-settings.js";

type Row = Record<string, unknown>;
const rowsOf = async (db: Db, q: SQL): Promise<Row[]> =>
  ((await db.execute<Row>(q)) as { rows: Row[] }).rows;
const str = (v: unknown): string => {
  if (typeof v !== "string") throw new Error("unexpected column");
  return v;
};

/** One sealed table: its key, the parent its binding is made of, and how a row opens and seals. */
interface SealedTable {
  readonly name: string;
  readonly id: SQL;
  readonly table: SQL;
  /** The parent row of the same org, joined as `p`; never an argument (§2.4). */
  readonly parent: SQL;
  readonly columns: SQL;
  readonly open: (key: ConnectorKey, row: Row, sealed: SealedSecret) => string | null;
  readonly seal: (key: ConnectorKey, row: Row, secret: string) => SealedSecret;
}

const connector = (r: Row) => ({
  orgId: str(r["org_id"]),
  accountId: str(r["id"]),
  provider: str(r["provider"]) as ConnectorProvider,
  host: r["host"] === null ? null : str(r["host"]),
});
const site = (r: Row) =>
  cmsSiteSealBinding({
    orgId: str(r["org_id"]),
    siteId: str(r["id"]),
    baseUrl: str(r["base_url"]),
  });
const slack = (r: Row) => ({
  orgId: str(r["org_id"]),
  installationId: str(r["id"]),
  teamId: str(r["team_id"]),
});

const TABLES: readonly SealedTable[] = [
  {
    name: "cms_site_secrets",
    table: sql`cms_site_secrets`,
    id: sql`site_id`,
    parent: sql`join cms_sites p on p.id = s.site_id and p.org_id = s.org_id`,
    columns: sql`p.base_url`,
    open: (k, r, s) => openCmsSiteSecret(k, site(r), s),
    seal: (k, r, v) => sealCmsSiteSecret(k, site(r), v),
  },
  {
    name: "connector_secrets",
    table: sql`connector_secrets`,
    id: sql`account_id`,
    parent: sql`join connector_accounts p on p.id = s.account_id and p.org_id = s.org_id`,
    columns: sql`p.provider, p.host`,
    open: (k, r, s) => openConnectorSecret(k, connector(r), s),
    seal: (k, r, v) => sealConnectorSecret(k, connector(r), v),
  },
  {
    name: "slack_installation_secrets",
    table: sql`slack_installation_secrets`,
    id: sql`installation_id`,
    parent: sql`join slack_installations p on p.id = s.installation_id and p.org_id = s.org_id`,
    columns: sql`p.team_id`,
    open: (k, r, s) => openSlackInstallationSecret(k, slack(r), s),
    seal: (k, r, v) => sealSlackInstallationSecret(k, slack(r), v),
  },
];

const idsOf = async (db: Db, t: SealedTable): Promise<string[]> =>
  (await rowsOf(db, sql`select s.${t.id}::text as id from ${t.table} s order by 1`)).map((r) =>
    str(r["id"]),
  );

/** The row as it is now with what its binding is made of, or null when it is gone. */
const readRow = async (db: Db, t: SealedTable, id: string): Promise<Row | null> =>
  (
    await rowsOf(
      db,
      sql`select s.${t.id}::text as id, s.org_id::text as org_id, s.key_id, s.nonce, s.ciphertext, ${t.columns}
            from ${t.table} s ${t.parent} where s.${t.id} = ${id}::uuid`,
    )
  )[0] ?? null;

const sealedOf = (r: Row): SealedSecret => ({
  keyId: str(r["key_id"]),
  nonce: r["nonce"] as Buffer,
  ciphertext: r["ciphertext"] as Buffer,
});

/** The plain secret of a row, or null. A parent no binding can be made of is a row that does not open. */
const openRow = (t: SealedTable, key: ConnectorKey, row: Row): string | null => {
  try {
    return t.open(key, row, sealedOf(row));
  } catch {
    return null;
  }
};

/** The stored row did not open to the same value with the current key alone: it is rolled back. */
class ReadBackError extends Error {}

export interface TableCounts {
  resealed: number;
  current: number;
  /** Replaced or deleted between the read and the write: left as it is (§2.6). */
  changed: number;
  /** A loaded key has the row's id and does not open it: the wrong key, or a corrupt row. */
  failed: string[];
  /** Opened, and could not be written or read back (a lock, a lost connection): run again. */
  notWritten: string[];
  unknownKey: string[];
}

export interface ResealReport {
  /** False: no row under the current id opened with the current key, so nothing was written. */
  readonly keyProven: boolean;
  readonly tables: Readonly<Record<string, TableCounts>>;
  /** Rows of each table, pending ones included, whose id is not the current one, at the end. */
  readonly left: Readonly<Record<string, number>>;
  readonly done: boolean;
}

export interface ResealOptions {
  readonly dryRun?: boolean;
  /** Test seams: around the write of one row. */
  readonly beforeWrite?: (table: string, id: string) => Promise<void>;
  readonly beforeReadBack?: (tx: Db, table: string, id: string) => Promise<void>;
}

/** One row under the current key, in one transaction. False: another writer changed it first. */
async function resealRow(
  owner: Db,
  t: SealedTable,
  key: ConnectorKey,
  row: Row,
  secret: string,
  o: ResealOptions,
): Promise<boolean> {
  const id = str(row["id"]);
  const old = sealedOf(row);
  const current: ConnectorKey = { id: key.id, key: key.key };
  const next = t.seal(current, row, secret);
  await o.beforeWrite?.(t.name, id);
  return owner.transaction(async (tx) => {
    // A writer that holds the row is not waited for long: the next run finds the row again.
    await tx.execute(sql`set local lock_timeout = '5s'`);
    // Only the row as it was read, and only its three columns: never a delete and insert, so a
    // secret that was revoked or replaced meanwhile is neither brought back nor overwritten.
    const wrote = await rowsOf(
      tx,
      sql`update ${t.table} set key_id = ${next.keyId}, nonce = ${next.nonce}, ciphertext = ${next.ciphertext}
           where ${t.id} = ${id}::uuid and key_id = ${old.keyId} and nonce = ${old.nonce}
             and ciphertext = ${old.ciphertext} returning 1 as n`,
    );
    if (wrote.length === 0) return false;
    await o.beforeReadBack?.(tx, t.name, id);
    const back = await readRow(tx, t, id);
    if (back === null || openRow(t, current, back) !== secret) throw new ReadBackError();
    return true;
  });
}

/**
 * Seals the rows again. `owner` is the migration owner's connection: no runtime role may write them.
 * A row that fails is counted and the run goes on; its error is never given, for it can hold a value.
 */
export async function resealConnectorSecrets(
  owner: Db,
  key: ConnectorKey,
  o: ResealOptions = {},
): Promise<ResealReport> {
  const tables: Record<string, TableCounts> = {};
  const todo: { t: SealedTable; id: string }[] = [];
  let proven = false;
  // First every row is opened. Nothing is written before one row that this run did not write has
  // opened under the current id: a wrong key of the right form would pass its own read-back (§2.6).
  for (const t of TABLES) {
    const c: TableCounts = {
      resealed: 0,
      current: 0,
      changed: 0,
      failed: [],
      notWritten: [],
      unknownKey: [],
    };
    tables[t.name] = c;
    for (const id of await idsOf(owner, t)) {
      const row = await readRow(owner, t, id);
      if (row === null) {
        c.changed += 1;
        continue;
      }
      const keyId = str(row["key_id"]);
      const opened = openRow(t, key, row) !== null;
      if (keyId !== key.id && keyId !== key.secondary?.id) c.unknownKey.push(id);
      else if (!opened) c.failed.push(id);
      else if (keyId === key.id) {
        proven = true;
        c.current += 1;
      } else todo.push({ t, id });
    }
  }
  for (const { t, id } of proven ? todo : []) {
    const c = tables[t.name] as TableCounts;
    if (o.dryRun === true) {
      c.resealed += 1;
      continue;
    }
    try {
      // Read again, so that a secret is in memory for its own row only.
      const row = await readRow(owner, t, id);
      const secret = row === null ? null : openRow(t, key, row);
      if (row === null || str(row["key_id"]) === key.id) c.changed += 1;
      else if (secret === null) c.failed.push(id);
      else if (await resealRow(owner, t, key, row, secret, o)) c.resealed += 1;
      else c.changed += 1;
    } catch {
      c.notWritten.push(id);
    }
  }
  const left: Record<string, number> = {};
  for (const [name, table] of [
    ...TABLES.map((t) => [t.name, t.table] as const),
    ["connector_pending_secrets", sql`connector_pending_secrets`] as const,
  ]) {
    const [n] = await rowsOf(
      owner,
      sql`select count(*)::int as n from ${table} s where s.key_id <> ${key.id}`,
    );
    left[name] = Number(n?.["n"]);
  }
  const clean = Object.values(tables).every(
    (c) => c.failed.length + c.notWritten.length + c.unknownKey.length === 0,
  );
  const done = clean && Object.values(left).every((n) => n === 0);
  return { keyProven: proven || (todo.length === 0 && clean), tables, left, done };
}

export interface ResealCliIo {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Tests give their own connection; otherwise one is opened on MIGRATION_DATABASE_URL. */
  readonly owner?: Db;
}

export const KEY_NOT_PROVEN =
  "nothing written: no stored secret opens with the current key under its id. Make one new secret through a running service (ADR-040, step 2), or correct the key";
export const RESEAL_DB_ERROR =
  "stopped: database error (each row is its own transaction; running this again is safe)";

/**
 * One connection as the owner. A connection that is lost, idle or inside a row's transaction, fails
 * that row's query and no more: without the two listeners it would end the program with pg's own text.
 */
export function ownerPool(url: string): ReturnType<typeof createPinnedPool> {
  const pool = createPinnedPool({ connectionString: url, max: 1 });
  pool.on("error", () => undefined);
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  return pool;
}

/** 0: every row is under the current key; 1: not finished; 2: usage or key. Prints no value, ever. */
export async function runResealCli(io: ResealCliIo): Promise<number> {
  const dryRun = io.argv.length === 1 && io.argv[0] === "--dry-run";
  if (io.argv.length > 0 && !dryRun) {
    io.err("usage: reseal-connector-secrets.ts [--dry-run]  (the keys come from the environment)");
    return 2;
  }
  let key: ConnectorKey | null;
  try {
    key = connectorKeyFromEnv(io.env);
  } catch (e) {
    io.err(e instanceof ConnectorKeyError ? e.message : "LEVYRAIL_CONNECTOR_SECRET_KEY is invalid");
    return 2;
  }
  if (key === null) {
    io.err("LEVYRAIL_CONNECTOR_SECRET_KEY is required (the services' current key)");
    return 2;
  }
  const url = io.env.MIGRATION_DATABASE_URL;
  if (io.owner === undefined && (url === undefined || url === "")) {
    io.err("MIGRATION_DATABASE_URL is required (only the owner may write a sealed secret)");
    return 2;
  }
  let pool: ReturnType<typeof createPinnedPool> | null = null;
  try {
    pool = io.owner === undefined ? ownerPool(url ?? "") : null;
    const owner = io.owner ?? drizzle(pool as NonNullable<typeof pool>, { schema });
    // First, so that an environment of the step before (§2.5) is seen: it would seal the other way.
    io.out(`current key id=${key.id} secondary key id=${key.secondary?.id ?? "none"}`);
    const r = await resealConnectorSecrets(owner, key, { dryRun });
    for (const [name, c] of Object.entries(r.tables)) {
      io.out(
        `${name}: ${dryRun ? "to re-seal" : "re-sealed"}=${String(c.resealed)} already current=${String(c.current)} changed meanwhile=${String(c.changed)} does not open=${String(c.failed.length)} not written=${String(c.notWritten.length)} unknown key id=${String(c.unknownKey.length)}`,
      );
      for (const id of c.failed) io.out(`${name}: does not open ${id}`);
      for (const id of c.notWritten) io.out(`${name}: not written ${id}`);
      for (const id of c.unknownKey) io.out(`${name}: unknown key id ${id}`);
    }
    for (const [name, n] of Object.entries(r.left))
      io.out(`${name}: not under the current key=${String(n)}`);
    if (!r.keyProven) io.err(KEY_NOT_PROVEN);
    io.out(r.done ? "finished: every row is under the current key" : "not finished");
    return r.done ? 0 : 1;
  } catch {
    // A database error can quote values: only fixed text is printed.
    io.err(RESEAL_DB_ERROR);
    return 1;
  } finally {
    await pool?.end().catch(() => undefined);
  }
}

/** True when this file is the program run (also through a symlink or a path with spaces). */
const isMain = (): boolean => {
  const arg = process.argv[1];
  if (arg === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(arg)).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  process.exitCode = await runResealCli({
    argv: process.argv.slice(2),
    env: process.env,
    out: (l) => {
      console.log(l);
    },
    err: (l) => {
      console.error(l);
    },
  });
}

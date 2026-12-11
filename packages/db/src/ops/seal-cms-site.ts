// #1234 step 2 (ADR-006 §2.2, migration 0104): the operator seals the WordPress credential of one
// managed site, so the worker reads it from `cms_site_secrets` instead of `LEVYRAIL_CRED_<ref>`.
// Run by a person on the environment it is for, never in CI:
//
//   MIGRATION_DATABASE_URL=… LEVYRAIL_CONNECTOR_SECRET_KEY=… [LEVYRAIL_CONNECTOR_SECRET_KEY_ID=…] \
//     pnpm exec tsx packages/db/src/ops/seal-cms-site.ts <site-uuid>   < credential-on-stdin
//
// The credential (`user:application password`) is read from stdin only, so it is never in argv or
// a shell history; nothing printed ever contains it. The key must be the worker's: a row sealed
// with another key is refused by the worker (`credential_unopenable`), never replaced by env.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Db } from "../db.js";
import * as schema from "../schema.js";
import { createPinnedPool } from "../session-settings.js";
import { cmsSiteSecretFor, setCmsSiteSecret } from "../actions/cms-site-secrets.js";
import {
  CONNECTOR_SECRET_MAX_BYTES,
  type ConnectorKey,
  ConnectorKeyError,
  cmsSiteSealBinding,
  connectorKeyFromEnv,
  openCmsSiteSecret,
  sealCmsSiteSecret,
} from "../actions/connector-seal.js";

/** A refusal before anything is written. Its message is fixed text: never a value. */
export class SealUsageError extends Error {
  override readonly name = "SealUsageError";
}

/** The stored row did not open to the same value: rolled back, the site keeps what it had. */
export class SealReadBackError extends Error {
  override readonly name = "SealReadBackError";
  constructor() {
    super("the stored credential does not read back; nothing was changed");
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `user:application password`, both parts non-empty, one line, within the seal's limit. */
function checkCredential(credential: string): void {
  const colon = credential.indexOf(":");
  if (colon <= 0 || colon === credential.length - 1)
    throw new SealUsageError("the credential must be user:application-password");
  // A control or format character (a second line, a tab, DEL, a zero-width space, a byte order
  // mark) or a line/paragraph separator is a paste mistake, not part of a password.
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(credential))
    throw new SealUsageError(
      "the credential must be one line without control, invisible or byte order mark characters",
    );
  if (Buffer.byteLength(credential) > CONNECTOR_SECRET_MAX_BYTES)
    throw new SealUsageError("the credential is too long");
}

export interface SealedSite {
  readonly siteId: string;
  readonly orgId: string;
  readonly host: string;
  readonly keyId: string;
}

/**
 * Seals `credential` for site `siteId` (its own org, its host now) and stores it, replacing the
 * one it had. `owner` is the migration owner's connection: no runtime role may store one. Then
 * reads it back as the worker would (under the site's org) and checks it opens to the same value.
 * Throws `SealUsageError` before any write for a bad credential or an unknown site.
 */
export async function sealCmsSiteCredential(
  owner: Db,
  key: ConnectorKey,
  siteId: string,
  credential: string,
  /** Test seam only: runs inside the transaction between the write and the read-back. */
  beforeReadBack?: (tx: Db) => Promise<void>,
): Promise<SealedSite> {
  if (!UUID.test(siteId)) throw new SealUsageError("the site id must be a uuid");
  checkCredential(credential);
  const result: unknown = await owner.execute(
    sql`select org_id::text as org_id, base_url from cms_sites where id = ${siteId}::uuid`,
  );
  const [site] = (result as { rows: { org_id: string; base_url: string }[] }).rows;
  if (site === undefined) throw new SealUsageError("no such site");
  const binding = cmsSiteSealBinding({ orgId: site.org_id, siteId, baseUrl: site.base_url });
  // The write and the read-back in one transaction: a value that does not open as the worker
  // would open it is rolled back, and the site keeps the row it had.
  await owner.transaction(async (tx) => {
    await setCmsSiteSecret(tx, siteId, sealCmsSiteSecret(key, binding, credential));
    if (beforeReadBack !== undefined) await beforeReadBack(tx);
    // As the worker reads it: under the site's org (SET LOCAL, this transaction only).
    await tx.execute(sql`select set_config('app.org_id', ${site.org_id}, true)`);
    const back = await cmsSiteSecretFor(tx, siteId);
    const opened =
      back === null
        ? null
        : openCmsSiteSecret(
            key,
            cmsSiteSealBinding({ orgId: back.orgId, siteId: back.siteId, baseUrl: back.baseUrl }),
            back.sealed,
          );
    if (opened !== credential) throw new SealReadBackError();
  });
  return { siteId, orgId: site.org_id, host: binding.host, keyId: key.id };
}

export interface SealCliIo {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: () => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Tests give their own connection; otherwise one is opened on MIGRATION_DATABASE_URL. */
  readonly owner?: Db;
}

export const UNKNOWN_OR_NOT_SEALED =
  "not sealed: database or input error (if the connection was lost while committing, the outcome is unknown; sealing again is safe)";

const USAGE =
  "usage: seal-cms-site.ts <site-uuid>  (credential user:application-password on stdin)";

/** 0 sealed; 2 usage, key or credential; 1 database or read-back. Prints no value, ever. */
export async function runSealCli(io: SealCliIo): Promise<number> {
  if (io.argv.length !== 1) {
    io.err(io.argv.length > 1 ? `${USAGE}; the credential is never an argument` : USAGE);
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
    io.err("LEVYRAIL_CONNECTOR_SECRET_KEY is required (the worker's key)");
    return 2;
  }
  const url = io.env.MIGRATION_DATABASE_URL;
  if (io.owner === undefined && (url === undefined || url === "")) {
    io.err("MIGRATION_DATABASE_URL is required (only the owner may store a site credential)");
    return 2;
  }
  let pool: ReturnType<typeof createPinnedPool> | null = null;
  try {
    // One trailing line end is the terminal's, not the password's.
    const credential = (await io.stdin()).replace(/\r?\n$/, "");
    pool = io.owner === undefined ? createPinnedPool({ connectionString: url, max: 1 }) : null;
    // An idle client's error would otherwise crash the run with pg's own text.
    pool?.on("error", () => undefined);
    const owner = io.owner ?? drizzle(pool as NonNullable<typeof pool>, { schema });
    const s = await sealCmsSiteCredential(owner, key, io.argv[0] ?? "", credential);
    io.out(`sealed site=${s.siteId} org=${s.orgId} host=${s.host} key=${s.keyId}`);
    return 0;
  } catch (e) {
    if (e instanceof SealUsageError) {
      io.err(e.message);
      return 2;
    }
    // A database or stdin error can quote values: only fixed text is printed. A read-back
    // failure is rolled back for sure; a lost connection during COMMIT is not known (rule 5).
    io.err(e instanceof SealReadBackError ? `not sealed: ${e.message}` : UNKNOWN_OR_NOT_SEALED);
    return 1;
  } finally {
    await pool?.end().catch(() => undefined);
  }
}

/** The credential as piped on stdin: never from a terminal, and valid UTF-8 only. */
export const readCredential = async (
  input: AsyncIterable<Buffer | string> & { readonly isTTY?: boolean },
): Promise<string> => {
  // Typed at a terminal the value is echoed and stays in the scrollback: pipe it instead.
  if (input.isTTY === true)
    throw new SealUsageError(
      "pipe the credential on stdin (read -rs C; printf '%s' \"$C\" | …), never type it here",
    );
  const chunks: Buffer[] = [];
  for await (const c of input) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new SealUsageError("the credential is not valid UTF-8");
  }
};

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
  process.exitCode = await runSealCli({
    argv: process.argv.slice(2),
    env: process.env,
    stdin: () => readCredential(process.stdin),
    out: (l) => {
      console.log(l);
    },
    err: (l) => {
      console.error(l);
    },
  });
}

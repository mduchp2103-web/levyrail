// ADR-038 (migration 0198): the checks of a public page that a visitor asks for without an account.
// They all belong to one organization, PUBLIC_CHECK_ORG, which the database functions fix themselves:
// no function here takes an org. The app's four run with no org in the session; the worker's three run
// as `levyrail_worker` and hold or check the claim themselves. Errors carry a fixed message: drizzle's
// own embeds the parameters (the address, the text, a hash of the secret), which must not reach a log.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { sqlStateOf } from "../receipt-signer.js";
import { VerificationDbError, verificationDbCause } from "./index.js";

/** Why a check was not made; nothing was stored. */
export type PublicCheckRefusal =
  /** The owner of the site asked not to be read. */
  | "host_refused"
  /** The database's own ceiling: 1,000 checks a UTC day, 50 of one site. */
  | "ceiling";

const REFUSALS: Readonly<Record<string, PublicCheckRefusal>> = {
  LRC01: "host_refused",
  LRC02: "ceiling",
};

export class PublicCheckRefused extends Error {
  override readonly name = "PublicCheckRefused";
  constructor(readonly refusal: PublicCheckRefusal) {
    super(refusal);
  }
}

async function call<T>(fn: string, run: () => Promise<unknown>, map: (rows: Row[]) => T) {
  let res: unknown;
  try {
    res = await run();
  } catch (err) {
    const code = sqlStateOf(err);
    const refusal = code === undefined ? undefined : REFUSALS[code];
    if (refusal !== undefined) throw new PublicCheckRefused(refusal);
    throw new VerificationDbError(fn, code, verificationDbCause(err));
  }
  return map((res as { rows: Row[] }).rows);
}
type Row = Record<string, unknown>;

const iso = (column: string) =>
  sql.raw(`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

export interface NewPublicCheck {
  readonly verificationId: string;
  /** `newPublicVerificationId()`; it answers only once the check is VERIFIED and signed. */
  readonly publicId: string;
  /** Checked and normalised by the route. */
  readonly url: string;
  /** The registrable domain of its host, by the route: the host itself, or what it ends in. */
  readonly site: string;
  /** Checked and folded by the route; stored only until the check ends. */
  readonly contains: string;
  readonly expectedSha256: string;
  readonly secretSha256: string;
}

/** Stores a check with its event and its job. Throws `PublicCheckRefused`. Returns when it was asked. */
export const createPublicCheck = (db: Db, c: NewPublicCheck): Promise<Date> =>
  call(
    "create_public_check",
    () =>
      db.execute(sql`select ${iso("at")} as at from create_public_check(${c.verificationId}::uuid,
        ${c.publicId}, ${c.url}, ${c.site}, ${c.contains}, ${c.expectedSha256}, ${c.secretSha256}) as at`),
    (rows) => new Date(String(rows[0]?.["at"])),
  );

export interface PublicCheckResult {
  readonly verificationId: string;
  readonly state: "reading" | "done";
  readonly verdict: string | null;
  readonly code: string | null;
  readonly retentionUntil: Date;
}

/** The asker's read. Null for a wrong secret and a withdrawn, expired or unknown check alike. */
export const publicCheckResult = (
  db: Db,
  publicId: string,
  secretSha256: string,
): Promise<PublicCheckResult | null> =>
  call(
    "public_check_result",
    () =>
      db.execute(sql`select verification_id, state, verdict, code, ${iso("retention_until")} as until
        from public_check_result(${publicId}, ${secretSha256})`),
    ([r]) =>
      r === undefined
        ? null
        : {
            verificationId: r["verification_id"] as string,
            state: r["state"] as "reading" | "done",
            verdict: r["verdict"] as string | null,
            code: r["code"] as string | null,
            retentionUntil: new Date(r["until"] as string),
          },
  );

/** Withdraws a check for good; false exactly when `publicCheckResult` answers null. */
export const withdrawPublicCheck = (
  db: Db,
  publicId: string,
  secretSha256: string,
): Promise<boolean> =>
  call(
    "withdraw_public_check",
    () => db.execute(sql`select withdraw_public_check(${publicId}, ${secretSha256}) as ok`),
    (rows) => rows[0]?.["ok"] === true,
  );

/** The host of a check, exactly while `publicVerification` answers the id; null for all else. */
export const publicVerificationHost = (db: Db, publicId: string): Promise<string | null> =>
  call(
    "public_verification_host",
    () => db.execute(sql`select public_verification_host(${publicId}) as host`),
    (rows) => (rows[0]?.["host"] ?? null) as string | null,
  );

export interface PublicCheckClaim {
  readonly jobId: string;
  readonly claimToken: string;
}
export interface PublicCheckJob extends PublicCheckClaim {
  readonly leaseUntil: Date;
  readonly verificationId: string;
  readonly url: string;
  readonly contains: string;
}

/**
 * Ends the checks that will not be read (with `on: false`, all that wait), then hands out the oldest one,
 * unless two are being read. Each is handed out once: read it at most once.
 */
export const claimPublicCheck = (
  db: Db,
  o: { readonly on: boolean; readonly leaseSeconds: number },
): Promise<PublicCheckJob | null> =>
  call(
    "claim_public_check",
    () =>
      db.execute(sql`select job_id, claim_token, ${iso("lease_until")} as until, verification_id, url,
        contains from claim_public_check(${o.on}, ${o.leaseSeconds})`),
    ([r]) =>
      r === undefined
        ? null
        : {
            jobId: r["job_id"] as string,
            claimToken: r["claim_token"] as string,
            leaseUntil: new Date(r["until"] as string),
            verificationId: r["verification_id"] as string,
            url: r["url"] as string,
            contains: r["contains"] as string,
          },
  );

export interface PublicCheckRecord {
  readonly verdict: "VERIFIED" | "MISMATCH" | "NOT_FOUND" | "UNVERIFIABLE";
  readonly code: string | null;
  /** Members: fetched_at, status, type, bytes, address_class, redirects. Never the address. */
  readonly evidence: Readonly<Record<string, string | number>>;
  readonly checkedAt: Date;
}

/** Stores the verdict of the one read. A `VerificationDbError` with 55P03: the claim is gone. */
export const recordPublicCheck = (
  db: Db,
  claim: PublicCheckClaim,
  r: PublicCheckRecord,
): Promise<void> =>
  call(
    "record_public_check",
    () =>
      db.execute(sql`select record_public_check(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
        ${r.verdict}, ${r.code}, ${JSON.stringify(r.evidence)}::jsonb, ${r.checkedAt.toISOString()}::timestamptz)`),
    () => undefined,
  );

/** Clears the addresses of up to `limit` checks, 90 days old or of a host refused now; how many. */
export const expirePublicChecks = (db: Db, limit = 500): Promise<number> =>
  call(
    "expire_public_checks",
    () => db.execute(sql`select expire_public_checks(${limit}) as n`),
    (rows) => Number(rows[0]?.["n"]),
  );

/** A check asked with an agent key (ADR-038 §8): `askerSha256` is the keyed hash of the account, 32 bytes. */
export const createPublicCheckForAsker = (
  db: Db,
  c: NewPublicCheck & { askerSha256: Buffer },
): Promise<Date> =>
  call(
    "create_public_check",
    () =>
      db.execute(sql`select ${iso("at")} as at from create_public_check(${c.verificationId}::uuid,
        ${c.publicId}, ${c.url}, ${c.site}, ${c.contains}, ${c.expectedSha256}, ${c.secretSha256},
        decode(${c.askerSha256.toString("hex")}, 'hex')) as at`),
    (rows) => new Date(String(rows[0]?.["at"])),
  );

/** The result for the asking account only; `null` for any other account or a check without one. */
export const publicCheckResultForAsker = (
  db: Db,
  publicId: string,
  askerSha256: Buffer,
): Promise<{ verificationId: string; state: string } | null> =>
  call(
    "public_check_result_for_asker",
    () =>
      db.execute(sql`select verification_id, state from public_check_result_for_asker(${publicId},
        decode(${askerSha256.toString("hex")}, 'hex'))`),
    (rows) =>
      rows[0]
        ? { verificationId: String(rows[0]["verification_id"]), state: String(rows[0]["state"]) }
        : null,
  );

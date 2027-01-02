import { DrizzleQueryError, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { sqlStateOf } from "../receipt-signer.js";

/**
 * Verify only (ADR-032 §3.2–§3.5, migrations 0151–0154): the TypeScript side of the database
 * functions. The route side runs inside `withOrg(db, orgId, …)` with the org of the credential,
 * never of the request body (rule 2); `create_verification` checks that org again. The worker side
 * runs as `levyrail_worker` outside any org; each function checks the claim itself.
 *
 * Errors carry a fixed message: drizzle's own error embeds the query's parameters (the payload, the
 * idempotency key, a claim token), which must not reach a log.
 * - `VerificationRefused`: one of the refusals the route maps; nothing was stored.
 * - `VerificationQuotaExceeded`: the day's limit of new verifications (0158); nothing was stored.
 * - `VerificationDbError` with a `code`: the database answered; nothing stored by this statement.
 *   For the worker, 55P03 (`lock_not_available`) means the claim is gone.
 * - `VerificationDbError` without a `code`: no answer came back; the outcome is unknown. A create is
 *   replayed by the caller with the same idempotency key (its replay is answered first).
 */

/** The refusals of `create_verification` (0153), one SQLSTATE each. */
export type VerificationRefusal =
  | "sandbox_not_verifiable"
  | "invalid_since"
  | "idempotency_key_mismatch"
  | "insufficient_role"
  | "not_found";

const REFUSALS: Readonly<Record<string, VerificationRefusal>> = {
  LRV01: "sandbox_not_verifiable",
  LRV02: "invalid_since",
  LRV03: "idempotency_key_mismatch",
  LRV04: "insufficient_role",
  // an org or connector account that is unknown or not this org's (0153); a key, agent or person
  // that is not the caller's own is 42501, a database error: the route's auth refuses it first
  P0002: "not_found",
};

export class VerificationRefused extends Error {
  override readonly name = "VerificationRefused";
  constructor(readonly refusal: VerificationRefusal) {
    super(refusal);
  }
}

/**
 * The org's verifications of today are at the limit (0158, SQLSTATE LRV05, ADR-032 §3.8 → `429
 * quota_exceeded`); nothing was stored. A class of its own, not a `VerificationRefusal`, so the
 * route's exhaustive map of those still compiles until it maps this one too.
 */
export class VerificationQuotaExceeded extends Error {
  override readonly name = "VerificationQuotaExceeded";
  readonly refusal = "quota_exceeded" as const;
  constructor() {
    super("quota_exceeded");
  }
}

export class VerificationDbError extends Error {
  override readonly name = "VerificationDbError";
  constructor(
    fn: string,
    readonly code: string | undefined,
    cause: VerificationDbCause,
  ) {
    super(`${fn} failed`, { cause });
  }
}

/**
 * What of the database's error is kept. Never its message, `detail` or `where`: they can hold a row
 * ("Failing row contains …": the idempotency key, the hashes, the payload) or a parameter (a claim
 * token in an invalid uuid).
 */
export interface VerificationDbCause {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
  readonly routine: string | undefined;
}

export const verificationDbCause = (err: unknown): VerificationDbCause => {
  const e = (err instanceof DrizzleQueryError ? err.cause : err) as Record<string, unknown> | null;
  const field = (k: string) => (typeof e?.[k] === "string" ? e[k] : undefined);
  return { code: sqlStateOf(err), constraint: field("constraint"), routine: field("routine") };
};

async function call<T>(fn: string, run: () => Promise<T>, refusals = false): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const code = sqlStateOf(err);
    // the refusals are create_verification's own (0153, and LRV05 of 0158); elsewhere these
    // codes are errors
    if (refusals && code === "LRV05") throw new VerificationQuotaExceeded();
    if (refusals && code !== undefined && Object.hasOwn(REFUSALS, code))
      throw new VerificationRefused(REFUSALS[code] as VerificationRefusal);
    throw new VerificationDbError(fn, code, verificationDbCause(err));
  }
}

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  (result as { rows: Record<string, unknown>[] }).rows;
const str = (fn: string, v: unknown): string => {
  if (typeof v !== "string") throw new Error(`${fn}: unexpected column type`);
  return v;
};
const strOrNull = (fn: string, v: unknown): string | null => (v === null ? null : str(fn, v));
const time = (fn: string, v: unknown): Date => {
  const d = v instanceof Date ? v : new Date(str(fn, v));
  if (Number.isNaN(d.getTime())) throw new Error(`${fn}: unexpected column type`);
  return d;
};
const timeOrNull = (fn: string, v: unknown): Date | null => (v === null ? null : time(fn, v));

/** One verify-only request, as the route has checked it (§3.2). */
export interface CreateVerificationInput {
  /** The new id (UUIDv7), chosen by the route. On a replay the first request's id is returned. */
  readonly id: string;
  /** The org of the credential. */
  readonly orgId: string;
  /** An agent's call: its agent and its own live key. A person's: the user, and their key if any. */
  readonly agentId: string | null;
  readonly apiKeyId: string | null;
  readonly userId: string | null;
  readonly type: string;
  readonly provider: string;
  readonly accountId: string | null;
  readonly objectId: string | null;
  readonly since: Date;
  readonly tier: string;
  readonly wait: string;
  /** The caller's own ids, stored as given. */
  readonly external: Readonly<Record<string, unknown>> | null;
  readonly idempotencyKey: string;
  /** SHA-256 hex of the canonical request, for the replay check. */
  readonly requestSha256: string;
  /** HMAC-SHA256 hex of `expected` under the org's key (§3.5). */
  readonly expectedSha256: string;
  /** What the judge compares against; cleared when the verdict is written. */
  readonly payload: Readonly<Record<string, unknown>>;
  /**
   * The account's verifications per UTC day (ADR-032 §3.8, ADR-005 §2.10), an integer from 0 to 1 000 000. A new
   * verification over it is refused `quota_exceeded` and nothing is stored; a replay is never
   * counted or refused. Required (#2032): 0159 closes the uncounted signature of 0153 to the API.
   */
  readonly maxPerDay: number;
}

/**
 * Creates one verification in `reading`, its event and its first read job, in one transaction
 * (rule 3); or answers a replay of the same idempotency key with the first id. `tx` is the
 * transaction of `withOrg(db, input.orgId, …)`.
 *
 * The count locks the account's row of today in `org_daily_usage` until commit, the
 * same row `take_action_quota` uses: call it last, in a short transaction.
 */
export const createVerification = async (
  tx: Db,
  i: CreateVerificationInput,
): Promise<{ verificationId: string; replayed: boolean }> =>
  call(
    "create_verification",
    async () => {
      const r = await tx.execute(sql`select verification_id, replay from create_verification(
      ${i.id}::uuid, ${i.orgId}::uuid, ${i.agentId}::uuid, ${i.apiKeyId}::uuid, ${i.userId}::uuid,
      ${i.type}, ${i.provider}, ${i.accountId}::uuid, ${i.objectId}, ${i.since.toISOString()}::timestamptz,
      ${i.tier}, ${i.wait}, ${i.external === null ? null : JSON.stringify(i.external)}::jsonb,
      ${i.idempotencyKey}, ${i.requestSha256}, ${i.expectedSha256}, ${JSON.stringify(i.payload)}::jsonb, ${i.maxPerDay}::integer)`);
      const [row] = rowsOf(r);
      if (row === undefined) throw new Error("create_verification: no row");
      return { verificationId: str("create_verification", row.verification_id), replayed: row.replay === true }; // prettier-ignore
    },
    true,
  );

/**
 * Today's counts of the account of this transaction's org (ADR-005 §2.10, ADR-032 §3.8; for
 * `GET /v1/usage`): what every client of the account created on the UTC day of the database clock,
 * the clock that decides the quotas. Two numbers, never which client. `day` is `YYYY-MM-DD`.
 */
export const accountUsageToday = async (
  tx: Db,
): Promise<{ day: string; actions: number; verifications: number; resetsAt: Date }> =>
  call("account_usage_today", async () => {
    const r = await tx.execute(
      sql`select to_char(day, 'YYYY-MM-DD') as day, actions, verifications from account_usage_today()`,
    );
    const [row] = rowsOf(r);
    const { actions, verifications } = row ?? {};
    if (typeof actions !== "number" || typeof verifications !== "number")
      throw new Error("account_usage_today: no row");
    const day = str("account_usage_today", row?.day);
    const resetsAt = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000);
    return { day, actions, verifications, resetsAt };
  });

/** The verifications of today for the account of this transaction's org, and the next reset. */
export const verificationsUsedToday = async (tx: Db): Promise<{ used: number; resetsAt: Date }> => {
  const { verifications, resetsAt } = await accountUsageToday(tx);
  return { used: verifications, resetsAt };
};

/** One stored read of a verification (§3.9), as the API shows it. */
export interface VerificationCheckRow {
  readonly check: string;
  readonly result: string;
  readonly code: string | null;
  readonly evidence: unknown;
  readonly checkedAt: Date;
}

/** A verification as the API shows it: never its payload, hashes or idempotency key. */
export interface VerificationRow {
  readonly id: string;
  readonly agentId: string | null;
  readonly type: string;
  readonly provider: string;
  readonly accountId: string | null;
  readonly objectId: string | null;
  readonly since: Date;
  readonly tier: string;
  readonly wait: string;
  readonly external: unknown;
  readonly state: string;
  readonly verdict: string | null;
  readonly code: string | null;
  readonly failed: string | null;
  readonly matchedBy: string | null;
  readonly decidedAt: Date | null;
  readonly duplicateOf: string | null;
  readonly rechecksOf: string | null;
  readonly createdAt: Date;
  readonly checks: readonly VerificationCheckRow[];
}

/** Who reads (§3.2): an agent's key sees its own agent's verifications only; a person, the org's. */
export interface VerificationReader {
  /** The agent of the credential, or null for a person of the org. */
  readonly agentId: string | null;
}

/**
 * The verification `id` and its checks, in the order they were recorded; or null when the reader
 * may not see it: another org's (a child org's included: only the session's own org, not every
 * org RLS shows), or, for an agent, another agent's. Never forbidden, only not found. `tx` is the
 * transaction of `withOrg` with the credential's org.
 */
export const verificationOf = async (
  tx: Db,
  id: string,
  reader: VerificationReader,
): Promise<VerificationRow | null> =>
  call("verification_read", async () => {
    const fn = "verification_read";
    const [v] = rowsOf(
      await tx.execute(sql`select id, agent_id, type, provider, account_id, object_id, since, tier, wait,
        external, state, verdict, code, failed, matched_by, decided_at, duplicate_of, rechecks_of, created_at
        from verifications where id = ${id}::uuid and org_id = app_current_org_id()
          and (${reader.agentId}::uuid is null or agent_id = ${reader.agentId}::uuid)`),
    );
    if (v === undefined) return null;
    const checks = rowsOf(
      await tx.execute(sql`select "check", result, code, evidence, checked_at from verification_checks
        where verification_id = ${id}::uuid order by recorded_at, checked_at, "check"`),
    ).map((c) => ({
      check: str(fn, c.check),
      result: str(fn, c.result),
      code: strOrNull(fn, c.code),
      evidence: c.evidence,
      checkedAt: time(fn, c.checked_at),
    }));
    return {
      id: str(fn, v.id),
      agentId: strOrNull(fn, v.agent_id),
      type: str(fn, v.type),
      provider: str(fn, v.provider),
      accountId: strOrNull(fn, v.account_id),
      objectId: strOrNull(fn, v.object_id),
      since: time(fn, v.since),
      tier: str(fn, v.tier),
      wait: str(fn, v.wait),
      external: v.external,
      state: str(fn, v.state),
      verdict: strOrNull(fn, v.verdict),
      code: strOrNull(fn, v.code),
      failed: strOrNull(fn, v.failed),
      matchedBy: strOrNull(fn, v.matched_by),
      decidedAt: timeOrNull(fn, v.decided_at),
      duplicateOf: strOrNull(fn, v.duplicate_of),
      rechecksOf: strOrNull(fn, v.rechecks_of),
      createdAt: time(fn, v.created_at),
      checks,
    };
  });

/** A verification's signature as `GET /v1/verifications/{id}` carries it (ADR-032 §3.6). */
export interface VerificationSignature {
  kid: string;
  /** Compact JWS: the JCS header `{"alg","kid","typ"}`, the stored payload, the signature. */
  jws: string;
}

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");

/** The form of a `kid`, as the CHECK of `receipt_signing_keys` (0114) pins it. */
const KID_FORM = /^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$/;

/**
 * The signature of verification `id`, or null while it is not signed (or it is not the session
 * org's). A verification has one version (§3.6); if a later key also signs it, the newest is
 * served. `tx` is the transaction of `withOrg` with the credential's org: call it after
 * `verificationOf` found the verification for that reader, in the same transaction.
 */
export const verificationSignature = async (
  tx: Db,
  id: string,
): Promise<VerificationSignature | null> =>
  call("verification_signature", async () => {
    const fn = "verification_signature";
    const [r] = rowsOf(
      await tx.execute(sql`select kid, payload, signature from verification_signatures
        where verification_id = ${id}::uuid and org_id = app_current_org_id()
        order by signed_at desc, kid desc limit 1`),
    );
    if (r === undefined) return null;
    const kid = str(fn, r.kid);
    if (!(r.payload instanceof Uint8Array) || !(r.signature instanceof Uint8Array)) {
      throw new Error(`${fn}: unexpected column types`);
    }
    // RFC 8785 sorts the members by name, so this literal is the canonical header; a kid is
    // lr-<yyyymm>-<8 hex> (0114's CHECK), with no character JSON would escape. Checked here too:
    // a kid of another form is a corrupt row, never served.
    if (!KID_FORM.test(kid)) throw new Error(`${fn}: unexpected kid form`);
    const header = `{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-verification+jws"}`;
    return {
      kid,
      jws: `${b64u(Buffer.from(header, "utf8"))}.${b64u(r.payload)}.${b64u(r.signature)}`,
    };
  });

/** A read job the worker holds (ADR-001a claim cycle), with what it reads. */
export interface VerificationJob {
  readonly jobId: string;
  readonly claimToken: string;
  readonly leaseUntil: Date;
  readonly claims: number;
  readonly verificationId: string;
  readonly orgId: string;
  readonly type: string;
  readonly provider: string;
  readonly accountId: string | null;
  readonly objectId: string | null;
  readonly since: Date;
  readonly tier: string;
  readonly payload: unknown;
}

/** Claims up to `limit` (1–100) due read jobs for `leaseSeconds` (1–600). Worker only. */
export const claimVerificationJobs = async (
  db: Db,
  limit: number,
  leaseSeconds: number,
): Promise<VerificationJob[]> =>
  call("claim_verification_job", async () => {
    const fn = "claim_verification_job";
    const r = await db.execute(
      sql`select * from claim_verification_job(${limit}::int, ${leaseSeconds}::int)`,
    );
    return rowsOf(r).map((j) => ({
      jobId: str(fn, j.job_id),
      claimToken: str(fn, j.claim_token),
      leaseUntil: time(fn, j.lease_until),
      claims: Number(j.claims),
      verificationId: str(fn, j.verification_id),
      orgId: str(fn, j.org_id),
      type: str(fn, j.type),
      provider: str(fn, j.provider),
      accountId: strOrNull(fn, j.account_id),
      objectId: strOrNull(fn, j.object_id),
      since: time(fn, j.since),
      tier: str(fn, j.tier),
      payload: j.payload,
    }));
  });

/** One read the judge made, stored with its evidence (rule 6). */
export interface VerificationCheckInput {
  readonly check: string;
  readonly result: "pass" | "fail" | "unknown";
  readonly code: string | null;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly checkedAt: Date;
}

export interface VerificationReadInput {
  readonly checks: readonly VerificationCheckInput[];
  readonly verdict: string;
  readonly code: string | null;
  readonly failed: string | null;
  /** How the object was found (0151): the reported id, or a search. Null unless VERIFIED. */
  readonly matchedBy: "reported" | "search" | null;
  /** The provider's own key of the object, for the duplicate rule of §3.4. */
  readonly objectKey: string | null;
}

/**
 * Stores the job's checks and its verdict, in one transaction with the event (rule 3): `done`, with
 * the earlier verification this one duplicates if any; or `reread` when a full verification is still
 * PENDING and another read is queued. Worker only; the claim is checked by the function.
 */
export const recordVerificationRead = async (
  db: Db,
  claim: { readonly jobId: string; readonly claimToken: string },
  r: VerificationReadInput,
): Promise<{ outcome: "done" | "reread"; duplicateOf: string | null }> =>
  call("record_verification_read", async () => {
    const fn = "record_verification_read";
    const checks = JSON.stringify(
      r.checks.map((c) => ({ check: c.check, result: c.result, code: c.code, evidence: c.evidence, checked_at: c.checkedAt.toISOString() })), // prettier-ignore
    );
    const [row] = rowsOf(
      await db.execute(sql`select outcome, duplicate_of from record_verification_read(
        ${claim.jobId}::uuid, ${claim.claimToken}::uuid, ${checks}::jsonb, ${r.verdict}, ${r.code},
        ${r.failed}, ${r.matchedBy}, ${r.objectKey})`),
    );
    const outcome = row?.outcome;
    if (outcome !== "done" && outcome !== "reread") throw new Error(`${fn}: unexpected outcome`);
    return { outcome, duplicateOf: strOrNull(fn, row?.duplicate_of ?? null) };
  });
export * from "./public-check.js";
export * from "./publication.js";
export * from "./sign.js";

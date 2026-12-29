// The database side of the signed-in half of the second step (ADR-041 §3, migration 0206): the
// SECURITY DEFINER functions of the auth role, each called as its own statement and so its own
// transaction. Every call takes the session's id and the hash of its secret and nothing else that
// says who asks: the database finds the person and the account (hard rule 2).
import type { Db } from "@levyrail/db";
import { type SQL, sql } from "drizzle-orm";

export interface SessionCredential {
  readonly sessionId: string;
  readonly secretHash: string;
}

/** What a route claims after a match: a time step of the app or the number of a recovery code. */
export type Claim = { readonly step: number } | { readonly recoveryN: number };

export interface Sealed {
  readonly bytes: Buffer;
  readonly keyId: string;
}

/** Call (a): the try is counted and committed before anything is compared. */
export type CodeTry =
  /** `sealed` is null when there is nothing to compare with; `dbStep` is the database clock's step. */
  | {
      readonly kind: "ok";
      readonly dbStep: number;
      readonly sealed: Sealed | null;
      readonly recovery: readonly (Sealed & { readonly n: number })[];
    }
  /** The sixth try of the 15-minute window; the seconds left in it on the database clock. */
  | { readonly kind: "throttled"; readonly retryAfterSeconds: number }
  /** No live session, or the day's tries are spent. */
  | { readonly kind: "refused" };

/** Anything but `ok` changed nothing. `required`: an account of the person requires the step. */
const DISABLE_OUTCOMES = ["ok", "no_session", "required", "wrong_code"] as const;
export type DisableOutcome = (typeof DISABLE_OUTCOMES)[number];
/** `not_holder`: the person does not hold the account of the session's org. */
const REQUIREMENT_OUTCOMES = ["ok", "no_session", "not_holder", "wrong_code"] as const;
export type RequirementOutcome = (typeof REQUIREMENT_OUTCOMES)[number];

/** One of the outcomes this code knows; any other (`invalid` too) is an error, never an answer. */
function outcome<T extends string>(known: readonly T[], said: string | undefined): T {
  const o = known.find((k) => k === said);
  if (o === undefined) throw new Error("a two-step function answered an unknown outcome");
  return o;
}

export interface SecondStepStore {
  status(
    s: SessionCredential,
  ): Promise<{ readonly enabled: boolean; readonly recoveryCodesLeft: number } | null>;
  tryCode(s: SessionCredential, kind: "app" | "recovery" | "pending"): Promise<CodeTry>;
  /** Raises `LRS10` (sign in again), `LRS11` (no session) or `LRS12` (no valid code). */
  begin(s: SessionCredential, pending: Sealed, claim: Claim | null): Promise<void>;
  /** The id of the session that replaces this one, or null when nothing was turned on. */
  confirm(
    s: SessionCredential,
    o: {
      readonly newSecretHash: string;
      readonly pending: Buffer;
      readonly step: number;
      readonly codes: readonly Buffer[];
      readonly keyId: string;
    },
  ): Promise<string | null>;
  disable(s: SessionCredential, claim: Claim): Promise<DisableOutcome>;
  newRecoveryCodes(
    s: SessionCredential,
    claim: Claim,
    codes: readonly Buffer[],
    keyId: string,
  ): Promise<boolean>;
  setRequired(s: SessionCredential, required: boolean, claim: Claim): Promise<RequirementOutcome>;
}

/** The seconds to the `retry_at` of a try function's row `t`, on the database clock; null without one. */
export const RETRY_AFTER = sql`ceil(extract(epoch from t.retry_at - clock_timestamp()))::int`;
export function throttled(retryAfter: number | null): Extract<CodeTry, { kind: "throttled" }> {
  if (retryAfter === null) throw new Error("a throttled try names no end of its window");
  return { kind: "throttled", retryAfterSeconds: retryAfter };
}

/** The unused recovery codes as both try functions answer them: three arrays in one order. */
export interface RecoveryRow {
  readonly recovery_n: number[] | null;
  readonly recovery_sealed: Buffer[] | null;
  readonly recovery_key_id: string[] | null;
}
export const recoveryOf = (r: RecoveryRow): (Sealed & { readonly n: number })[] =>
  (r.recovery_n ?? []).map((n, i) => ({
    n,
    bytes: r.recovery_sealed?.[i] ?? Buffer.alloc(0),
    keyId: r.recovery_key_id?.[i] ?? "",
  }));

export function dbSecondStepStore(authDb: Db): SecondStepStore {
  const one = async <T>(query: SQL): Promise<T | undefined> => {
    const result: unknown = await authDb.execute(query);
    return (Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows)[0];
  };
  const claimed = (c: Claim | null): SQL => {
    const step = c !== null && "step" in c ? c.step : null;
    const n = c !== null && "recoveryN" in c ? c.recoveryN : null;
    return sql`${step}::bigint, ${n}::integer`;
  };
  const who = (s: SessionCredential): SQL => sql`${s.sessionId}::uuid, ${s.secretHash}`;

  return {
    status: async (s) => {
      const r = await one<{ enabled: boolean; recovery_codes_left: number }>(
        sql`select enabled, recovery_codes_left from two_step_status(${who(s)})`,
      );
      return r === undefined
        ? null
        : { enabled: r.enabled, recoveryCodesLeft: r.recovery_codes_left };
    },
    tryCode: async (s, kind) => {
      const r = await one<
        {
          status: string;
          db_step: string | null;
          secret_sealed: Buffer | null;
          secret_key_id: string | null;
          pending_sealed: Buffer | null;
          pending_key_id: string | null;
          retry_after: number | null;
        } & RecoveryRow
      >(
        sql`select t.*, ${RETRY_AFTER} as retry_after
              from two_step_code_try(${who(s)}, ${kind}) t`,
      );
      if (r === undefined) throw new Error("two_step_code_try returned no row");
      if (r.status === "throttled") return throttled(r.retry_after);
      if (r.status !== "ok" || r.db_step === null) return { kind: "refused" };
      const bytes = kind === "pending" ? r.pending_sealed : r.secret_sealed;
      const keyId = kind === "pending" ? r.pending_key_id : r.secret_key_id;
      return {
        kind: "ok",
        dbStep: Number(r.db_step),
        sealed: bytes === null || keyId === null ? null : { bytes, keyId },
        recovery: recoveryOf(r),
      };
    },
    begin: async (s, pending, claim) => {
      await one(
        sql`select two_step_begin(${who(s)}, ${pending.bytes}, ${pending.keyId}, ${claimed(claim)})`,
      );
    },
    confirm: async (s, o) =>
      (
        await one<{ id: string | null }>(
          sql`select two_step_confirm(${who(s)}, ${o.newSecretHash}, ${o.pending}, ${o.step}::bigint,
                ${sql.param(o.codes)}::bytea[], ${o.keyId}) as id`,
        )
      )?.id ?? null,
    disable: async (s, claim) =>
      outcome(
        DISABLE_OUTCOMES,
        (await one<{ o: string }>(sql`select two_step_disable(${who(s)}, ${claimed(claim)}) as o`))
          ?.o,
      ),
    newRecoveryCodes: async (s, claim, codes, keyId) =>
      (
        await one<{ ok: boolean }>(
          sql`select two_step_new_recovery_codes(${who(s)}, ${claimed(claim)}, ${sql.param(codes)}::bytea[], ${keyId}) as ok`,
        )
      )?.ok === true,
    setRequired: async (s, required, claim) =>
      outcome(
        REQUIREMENT_OUTCOMES,
        (
          await one<{ o: string }>(
            sql`select two_step_set_required(${who(s)}, ${required}, ${claimed(claim)}) as o`,
          )
        )?.o,
      ),
  };
}

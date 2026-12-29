// The database side of the ticket half (ADR-041 §2.4, §2.7, migration 0206): the SECURITY DEFINER
// functions of the auth role, each its own statement and so its own transaction. The ticket's and
// the browser's hashes say who asks; the person comes back from the database, never from a request.
//
// NOT YET IN 0206, and needed (§3: every sealed value is bound to the person id, so it opens and is
// made only with it):
//   * `person_id` in the row of `second_step_try`;
//   * `second_step_setup_person(ticket_hash, browser_hash)`: the person of a live `setup` ticket.
// Without them these calls raise and the routes answer 503: no session, no secret.
import type { Db, SignedIn } from "@levyrail/db";
import { type SQL, sql } from "drizzle-orm";
import {
  type Claim,
  type CodeTry,
  type RecoveryRow,
  type Sealed,
  WINDOW_LEFT,
  recoveryOf,
} from "./store.js";
import type { TicketCredential } from "./ticket.js";

export type TicketTry =
  | (Extract<CodeTry, { kind: "ok" }> & { readonly ticketId: string; readonly personId: string })
  | Exclude<CodeTry, { kind: "ok" }>;

/** The session a second step makes: its secret's hash, the client's keyed address, its life. */
export interface NewSession {
  readonly secretHash: string;
  readonly ipHmac: string;
  readonly ttlSeconds: number;
}

export interface TicketStore {
  /** Call (a): the try is counted and committed before anything is compared. */
  tryCode(
    t: TicketCredential,
    purpose: "verify" | "setup",
    kind: "app" | "recovery",
  ): Promise<TicketTry>;
  /** Call (b), after a match only. Null: refused. Raises `LRS02` (locked) and `LRS03` (identity). */
  finish(
    t: TicketCredential,
    ticketId: string,
    claim: Claim,
    session: NewSession,
  ): Promise<SignedIn | null>;
  /** The person of a live `setup` ticket, or null. */
  setupPerson(t: TicketCredential): Promise<string | null>;
  /** Stores the pending secret; false: the ticket is no longer good for it. */
  setup(t: TicketCredential, pending: Sealed): Promise<boolean>;
  /** Turns the step on and makes the session. Null and the errors as `finish`. */
  confirm(
    t: TicketCredential,
    ticketId: string,
    o: {
      readonly pending: Buffer;
      readonly step: number;
      readonly codes: readonly Buffer[];
      readonly keyId: string;
    },
    session: NewSession,
  ): Promise<SignedIn | null>;
}

interface SessionRow {
  session_id: string;
  org_id: string;
  user_id: string;
  person_id: string;
  expires_at: Date | string;
}
const signedIn = (r: SessionRow | undefined): SignedIn | null =>
  r === undefined
    ? null
    : {
        sessionId: r.session_id,
        orgId: r.org_id,
        userId: r.user_id,
        personId: r.person_id,
        created: false,
        expiresAt: new Date(r.expires_at),
      };

export function dbTicketStore(authDb: Db): TicketStore {
  const one = async <T>(query: SQL): Promise<T | undefined> => {
    const result: unknown = await authDb.execute(query);
    return (Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows)[0];
  };
  const who = (t: TicketCredential): SQL => sql`${t.ticketHash}, ${t.browserHash}`;
  const made = (s: NewSession): SQL =>
    sql`${s.secretHash}, ${s.ipHmac}, make_interval(secs => ${s.ttlSeconds})`;

  return {
    tryCode: async (t, purpose, kind) => {
      const r = await one<
        {
          status: string;
          ticket_id: string | null;
          person_id?: string | null;
          db_step: string | null;
          secret_sealed: Buffer | null;
          secret_key_id: string | null;
          window_left: number;
        } & RecoveryRow
      >(
        sql`select t.*, ${WINDOW_LEFT} as window_left from second_step_try(${who(t)}, ${purpose}, ${kind}) t`,
      );
      if (r === undefined) throw new Error("second_step_try returned no row");
      if (r.status === "throttled") return { kind: "throttled", retryAfterSeconds: r.window_left };
      if (r.status !== "ok") return { kind: "refused" };
      if (r.ticket_id === null || r.db_step === null || typeof r.person_id !== "string")
        throw new Error("second_step_try names no ticket, step or person");
      return {
        kind: "ok",
        ticketId: r.ticket_id,
        personId: r.person_id,
        dbStep: Number(r.db_step),
        sealed:
          r.secret_sealed === null || r.secret_key_id === null
            ? null
            : { bytes: r.secret_sealed, keyId: r.secret_key_id },
        recovery: recoveryOf(r),
      };
    },
    finish: async (t, ticketId, claim, session) =>
      signedIn(
        await one<SessionRow>(
          sql`select session_id, org_id, user_id, person_id, expires_at
                from second_step_finish(${ticketId}::uuid, ${who(t)},
                  ${"step" in claim ? claim.step : null}::bigint,
                  ${"recoveryN" in claim ? claim.recoveryN : null}::integer, ${made(session)})`,
        ),
      ),
    setupPerson: async (t) =>
      (await one<{ id: string | null }>(sql`select second_step_setup_person(${who(t)}) as id`))
        ?.id ?? null,
    setup: async (t, pending) =>
      (
        await one<{ ok: boolean }>(
          sql`select second_step_setup_ticket(${who(t)}, ${pending.bytes}, ${pending.keyId}) as ok`,
        )
      )?.ok === true,
    confirm: async (t, ticketId, o, session) =>
      signedIn(
        await one<SessionRow>(
          sql`select session_id, org_id, user_id, person_id, expires_at
                from second_step_confirm_ticket(${ticketId}::uuid, ${who(t)}, ${o.pending},
                  ${o.step}::bigint, ${sql.param(o.codes)}::bytea[], ${o.keyId}, ${made(session)})`,
        ),
      ),
  };
}

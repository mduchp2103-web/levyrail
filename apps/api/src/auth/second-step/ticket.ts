// The ticket between the two steps of a sign-in (ADR-041 §2.4 points 3 and 4). The route makes 32
// random bytes for the page (the ticket, answered in the body and nowhere else) and 32 for the
// browser (an HttpOnly cookie); the database gets their SHA-256 only and decides, in the
// transaction that consumes the link or the code, whether there is a session or a ticket.
import { SecondStepTicketResponse } from "@levyrail/contracts/api";
import type { Db, SignInCodeInput, SignInInput, SignedIn } from "@levyrail/db";
import { isToken, randomToken, sha256Hex } from "@levyrail/oauth-core";
import { type SQL, sql } from "drizzle-orm";
import { sqlState } from "../../sql-state.js";
import { readCookie } from "../session-cookie.js";

export const SECOND_STEP_COOKIE = "__Host-levyrail_second_step";
const COOKIE_BASE = "Path=/; Secure; SameSite=Strict; HttpOnly";
/** Removes the browser's half once the ticket has done its work. */
export const SECOND_STEP_COOKIE_CLEAR = `${SECOND_STEP_COOKIE}=; ${COOKIE_BASE}; Max-Age=0`;
/** As long as the ticket: 5 minutes, 15 for a `setup` ticket. The row is what really ends it. */
const COOKIE_SECONDS = { required: 300, setup: 900 } as const;

/** What the database knows of a ticket and its browser: two SHA-256 in hex. */
export interface TicketCredential {
  readonly ticketHash: string;
  readonly browserHash: string;
}

/** A person held for a second step: no session was made. The two secrets leave in one answer. */
export interface Held {
  readonly secondStep: "required" | "setup";
  readonly ticket: string;
  readonly browser: string;
}

/** The two halves as a request carries them, or null when one is missing or has another form. */
export function ticketCredential(
  ticket: string,
  cookies: string | undefined,
): TicketCredential | null {
  const browser = readCookie(cookies, SECOND_STEP_COOKIE);
  if (!isToken(ticket) || !isToken(browser)) return null;
  return { ticketHash: sha256Hex(ticket), browserHash: sha256Hex(browser) };
}

/** `200` with the ticket in the body and its browser cookie: no session, no session cookie. */
export function ticketResponse(held: Held, alsoClear?: string): Response {
  const body: SecondStepTicketResponse = { second_step: held.secondStep, ticket: held.ticket };
  if (!SecondStepTicketResponse.safeParse(body).success)
    throw new Error("the ticket answer does not match its contract");
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Set-Cookie": `${SECOND_STEP_COOKIE}=${held.browser}; ${COOKIE_BASE}; Max-Age=${String(COOKIE_SECONDS[held.secondStep])}`,
  });
  if (alsoClear !== undefined) headers.append("Set-Cookie", alsoClear);
  return new Response(JSON.stringify(body), { status: 200, headers });
}

/** The identity of the token cannot be linked (ADR-011 §2.3): nothing was written, no sign-in. */
const IDENTITY_CONFLICT = "LRS03";

interface FirstStepRow {
  session_id: string | null;
  org_id: string;
  user_id: string;
  person_id: string;
  created: boolean;
  expires_at: Date | string | null;
  second_step: string | null;
}

async function firstStep(
  db: Db,
  call: (ticketHash: string, browserHash: string) => SQL,
): Promise<SignedIn | Held | null> {
  const [ticket, browser] = [randomToken(), randomToken()];
  const result: unknown = await db.execute(call(sha256Hex(ticket), sha256Hex(browser)));
  const [r] = Array.isArray(result)
    ? (result as FirstStepRow[])
    : (result as { rows: FirstStepRow[] }).rows;
  if (r === undefined) return null;
  if (r.second_step === "required" || r.second_step === "setup")
    return { secondStep: r.second_step, ticket, browser };
  // Anything else the function might say is not a session: only both of these are.
  if (r.second_step !== null || r.session_id === null || r.expires_at === null)
    throw new Error("the first step returned an unreadable row");
  return {
    sessionId: r.session_id,
    orgId: r.org_id,
    userId: r.user_id,
    personId: r.person_id,
    created: r.created,
    expiresAt: new Date(r.expires_at),
  };
}

const COLUMNS = sql.raw("session_id, org_id, user_id, person_id, created, expires_at, second_step");

/**
 * `signInWithMagicLink` of the release that knows the second step: the same call, errors and
 * `null`, or `Held`. Call it as `signInWithMagicLink` is called: its own READ COMMITTED transaction.
 */
export async function linkFirstStep(db: Db, i: SignInInput): Promise<SignedIn | Held | null> {
  try {
    return await firstStep(
      db,
      (ticketHash, browserHash) =>
        sql`select ${COLUMNS} from sign_in_first_step(${i.tokenHash}, ${i.sessionSecretHash}, ${i.ipHmac},
              make_interval(secs => ${i.sessionTtlSeconds}), ${i.signupsPerIpDay},
              ${i.budgetLimitMicros.toString()}::numeric, ${i.budgetCurrency},
              ${i.bindingHash ?? null}::text, ${ticketHash}, ${browserHash})`,
    );
  } catch (e) {
    if (sqlState(e) === IDENTITY_CONFLICT) return null;
    throw e;
  }
}

/** `verifySignInCode` of the release that knows the second step; a `null` must commit, as there. */
export const codeFirstStep = (db: Db, i: SignInCodeInput): Promise<SignedIn | Held | null> =>
  firstStep(
    db,
    (ticketHash, browserHash) =>
      sql`select ${COLUMNS} from verify_sign_in_code_first_step(${i.email},
            ${Buffer.from(i.codeHmac)}::bytea, ${i.addressHmac}, ${i.sessionSecretHash}, ${i.ipHmac},
            make_interval(secs => ${i.sessionTtlSeconds}), ${i.signupsPerIpDay},
            ${i.budgetLimitMicros.toString()}::numeric, ${i.budgetCurrency},
            ${ticketHash}, ${browserHash})`,
  );

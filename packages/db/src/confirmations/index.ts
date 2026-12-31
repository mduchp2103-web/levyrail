import { DrizzleQueryError, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { sqlStateOf } from "../receipt-signer.js";

/**
 * Confirmations of a receipt (ADR-034 §3): the TypeScript side of the
 * database functions. They run inside `withOrg(db, orgId, …)` with the org of the session, never of
 * the request (rule 2). A refusal is an outcome, not an error, and stored nothing, with one exception:
 * a refused request to the client may have closed one that no longer works. So commit on a refusal too.
 */
export type ConfirmationReceiptKind = "action" | "verification";

/** By the agency in 24 hours, of one version of a receipt and of all of an org's (0195). */
export const CONFIRMATIONS_PER_VERSION_PER_DAY = 10;
export const CONFIRMATIONS_PER_ORG_PER_DAY = 1000;

/**
 * Why an agency's confirmation or withdrawal was refused, in the order of ADR-034 §3.2. Before
 * `rate_limited` comes {@link AgencyVersionChanged}, which has the current version with it.
 */
export const AGENCY_CONFIRMATION_REFUSALS = [
  "insufficient_role",
  "not_agency_member",
  "not_found",
  "not_confirmable",
  "already_confirmed",
  "not_withdrawable",
  "rate_limited",
] as const;
export type AgencyConfirmationRefusal = (typeof AGENCY_CONFIRMATION_REFUSALS)[number];

export type AgencyConfirmationResult =
  | {
      readonly outcome: "recorded";
      readonly confirmationId: string;
      readonly receiptVersion: number;
      readonly confirmedAt: Date;
    }
  | { readonly outcome: AgencyConfirmationRefusal };

/** The database refused or did not answer. Its own text, which can hold a row, is not kept. */
export class ConfirmationDbError extends Error {
  override readonly name = "ConfirmationDbError";
  /** `code` undefined: no answer came back; the outcome is unknown. */
  constructor(
    fn: string,
    readonly code: string | undefined,
  ) {
    super(`${fn} failed`);
  }
}

/** The one row a function answers with. */
async function one(tx: Db, fn: string, query: SQL): Promise<Record<string, unknown> | undefined> {
  try {
    const r = await tx.execute(query);
    return (r as { rows: Record<string, unknown>[] }).rows[0];
  } catch (err) {
    if (err instanceof DrizzleQueryError || sqlStateOf(err) !== undefined)
      throw new ConfirmationDbError(fn, sqlStateOf(err));
    throw err;
  }
}

const timeOf = (fn: string, v: unknown): Date => {
  const d = v instanceof Date ? v : new Date(typeof v === "string" ? v : Number.NaN);
  if (Number.isNaN(d.getTime())) throw new Error(`${fn}: unexpected answer`);
  return d;
};

/**
 * The person saw another version than the receipt has now. Nothing was written. Show the receipt
 * again and let the person decide again: never send the current version back without a new click.
 */
export interface AgencyVersionChanged {
  readonly outcome: "receipt_version_changed";
  readonly currentReceiptVersion: number;
}

interface AgencyConfirmation {
  readonly userId: string;
  readonly kind: ConfirmationReceiptKind;
  readonly receiptId: string;
}

async function asAgency(
  tx: Db,
  i: AgencyConfirmation,
  withdraws: string | null,
  version: number | null,
): Promise<AgencyConfirmationResult | AgencyVersionChanged> {
  const fn = "confirm_receipt_as_agency";
  const row = await one(
    tx,
    fn,
    sql`select outcome, confirmation_id, receipt_version, confirmed_at, current_receipt_version
      from confirm_receipt_as_agency(${i.userId}::uuid, ${i.kind}, ${i.receiptId}::uuid, ${withdraws}::uuid,
                                     ${version}::integer)`,
  );
  const refusal = AGENCY_CONFIRMATION_REFUSALS.find((x) => x === row?.["outcome"]);
  if (refusal !== undefined) return { outcome: refusal };
  const current = row?.["current_receipt_version"];
  if (row?.["outcome"] === "receipt_version_changed" && typeof current === "number")
    return { outcome: "receipt_version_changed", currentReceiptVersion: current };
  const id = row?.["confirmation_id"];
  const stored = row?.["receipt_version"];
  if (row?.["outcome"] !== "recorded" || typeof id !== "string" || typeof stored !== "number")
    throw new Error(`${fn}: unexpected answer`);
  const confirmedAt = timeOf(fn, row["confirmed_at"]);
  return { outcome: "recorded", confirmationId: id, receiptVersion: stored, confirmedAt };
}

/**
 * Records that the agency person `userId` confirms the current version of the receipt or, with
 * `withdraws`, takes that confirmation back. The row and its event commit with `tx`.
 */
export async function confirmReceiptAsAgency(
  tx: Db,
  i: AgencyConfirmation & { readonly withdraws: string | null },
): Promise<AgencyConfirmationResult> {
  const r = await asAgency(tx, i, i.withdraws, null);
  if (r.outcome === "receipt_version_changed")
    throw new Error("confirm_receipt_as_agency: unexpected answer");
  return r;
}

/**
 * The same for the version the person saw: another version now is a refusal, never a row of it. The
 * caller has checked that it is an integer from 1 to 2147483647; another number is an error here.
 */
export async function confirmSeenReceiptAsAgency(
  tx: Db,
  i: AgencyConfirmation & { readonly receiptVersion: number },
): Promise<AgencyConfirmationResult | AgencyVersionChanged> {
  return asAgency(tx, i, null, i.receiptVersion);
}

const oneOf = <T extends string>(fn: string, words: readonly T[], v: unknown): T => {
  const word = words.find((w) => w === v);
  if (word === undefined) throw new Error(`${fn}: unexpected answer`);
  return word;
};

export const SET_CONFIRMATION_EMAIL_OUTCOMES = [
  "set",
  "unchanged",
  "insufficient_role",
  "not_agency_member",
] as const;
export type SetConfirmationEmailOutcome = (typeof SET_CONFIRMATION_EMAIL_OUTCOMES)[number];

/**
 * Stores the client org's address, unchecked, and voids its open requests. `email` is in lower case;
 * `codeHmac` is the HMAC-SHA-256 (hex) of the 6-digit code. Only on `set` does the route e-mail the code,
 * after `tx` has committed and once: with no answer from the mail provider it is not sent again.
 * `unchanged`: this address is checked already, nothing was written, and there is no code to send.
 */
export async function setClientConfirmationEmail(
  tx: Db,
  i: { readonly userId: string; readonly email: string; readonly codeHmac: string },
): Promise<SetConfirmationEmailOutcome> {
  const fn = "set_client_confirmation_email";
  const row = await one(
    tx,
    fn,
    sql`select set_client_confirmation_email(${i.userId}::uuid, ${i.email}, ${i.codeHmac}) as outcome`,
  );
  return oneOf(fn, SET_CONFIRMATION_EMAIL_OUTCOMES, row?.["outcome"]);
}

export const CHECK_CONFIRMATION_EMAIL_OUTCOMES = [
  "checked",
  "code_invalid",
  "insufficient_role",
  "not_agency_member",
] as const;
export type CheckConfirmationEmailOutcome = (typeof CHECK_CONFIRMATION_EMAIL_OUTCOMES)[number];

/**
 * Tries a code. Commit `tx` on `code_invalid` too: it counts the attempt, and a rolled-back one
 * would give unlimited guesses.
 */
export async function checkClientConfirmationEmail(
  tx: Db,
  i: { readonly userId: string; readonly codeHmac: string },
): Promise<CheckConfirmationEmailOutcome> {
  const fn = "check_client_confirmation_email";
  const row = await one(
    tx,
    fn,
    sql`select check_client_confirmation_email(${i.userId}::uuid, ${i.codeHmac}) as outcome`,
  );
  return oneOf(fn, CHECK_CONFIRMATION_EMAIL_OUTCOMES, row?.["outcome"]);
}

export type ClientConfirmationEmail =
  | { readonly outcome: "insufficient_role" }
  | {
      readonly outcome: "ok";
      readonly email: string | null;
      readonly status: "none" | "unchecked" | "checked";
    };

/** The address and where its check stands, for an `admin` of the client org. */
export async function clientConfirmationEmail(
  tx: Db,
  userId: string,
): Promise<ClientConfirmationEmail> {
  const fn = "client_confirmation_email";
  const row = await one(tx, fn, sql`select * from client_confirmation_email(${userId}::uuid)`);
  if (oneOf(fn, ["ok", "insufficient_role"] as const, row?.["outcome"]) === "insufficient_role")
    return { outcome: "insufficient_role" };
  const email = row?.["email"];
  if (email !== null && typeof email !== "string") throw new Error(`${fn}: unexpected answer`);
  const status = oneOf(fn, ["none", "unchecked", "checked"] as const, row?.["status"]);
  return { outcome: "ok", email, status };
}

/** Why a request to the client was refused, in the order of ADR-034 §3.2. */
export const CONFIRMATION_REQUEST_REFUSALS = [
  "insufficient_role",
  "not_agency_member",
  "not_found",
  "not_confirmable",
  "confirmation_email_unchecked",
  "confirmation_request_open",
  "rate_limited",
] as const;
export type ConfirmationRequestRefusal = (typeof CONFIRMATION_REQUEST_REFUSALS)[number];
export type ConfirmationRequestResult =
  | {
      readonly outcome: "requested";
      readonly requestId: string;
      readonly createdAt: Date;
      readonly expiresAt: Date;
    }
  | { readonly outcome: ConfirmationRequestRefusal };

/**
 * Asks the client org's checked address to confirm the receipt, or to withdraw its confirmation while
 * one is active. The request, its event and the e-mail's outbox row commit with `tx`; the worker
 * makes the link when it sends it.
 */
export async function requestClientConfirmation(
  tx: Db,
  i: {
    readonly userId: string;
    readonly kind: ConfirmationReceiptKind;
    readonly receiptId: string;
  },
): Promise<ConfirmationRequestResult> {
  const fn = "request_client_confirmation";
  const row = await one(
    tx,
    fn,
    sql`select outcome, request_id, created_at, expires_at
      from request_client_confirmation(${i.userId}::uuid, ${i.kind}, ${i.receiptId}::uuid)`,
  );
  const outcome = oneOf(
    fn,
    ["requested", ...CONFIRMATION_REQUEST_REFUSALS] as const,
    row?.["outcome"],
  );
  if (outcome !== "requested") return { outcome };
  const id = row?.["request_id"];
  if (typeof id !== "string") throw new Error(`${fn}: unexpected answer`);
  return {
    outcome,
    requestId: id,
    createdAt: timeOf(fn, row?.["created_at"]),
    expiresAt: timeOf(fn, row?.["expires_at"]),
  };
}

/** A link e-mail taken by the worker; its attempt and its token's hash are already recorded. */
export interface ClaimedConfirmationMail {
  readonly requestId: string;
  readonly orgId: string;
  /** 1 to 5: hand it back to `finishConfirmationMail`. */
  readonly attempt: number;
  readonly email: string;
  readonly agencyName: string;
  /** The link withdraws the client's active confirmation instead of confirming. */
  readonly withdraws: boolean;
  readonly expiresAt: Date;
}

/**
 * Takes one due e-mail, across orgs (worker role, no org context), for the token whose SHA-256 is
 * given. Commit it before the mail call: a claimed e-mail is never claimed again unless
 * `finishConfirmationMail` says that it was provably not sent. Null: nothing is due. `"ended"`: the due
 * one will never be sent; commit, then claim again in a new transaction.
 */
export async function claimConfirmationMail(
  tx: Db,
  tokenHash: string,
): Promise<ClaimedConfirmationMail | "ended" | null> {
  const fn = "claim_confirmation_mail";
  const row = await one(tx, fn, sql`select * from claim_confirmation_mail(${tokenHash})`);
  if (row === undefined) return null;
  if (oneOf(fn, ["claimed", "ended"] as const, row["outcome"]) === "ended") return "ended";
  const {
    request_id: requestId,
    org_id: orgId,
    attempt,
    email,
    agency_name: agencyName,
    withdraws,
  } = row;
  if (
    typeof requestId !== "string" ||
    typeof orgId !== "string" ||
    typeof attempt !== "number" ||
    typeof email !== "string" ||
    typeof agencyName !== "string" ||
    typeof withdraws !== "boolean"
  )
    throw new Error(`${fn}: unexpected answer`);
  const expiresAt = timeOf(fn, row["expires_at"]);
  return { requestId, orgId, attempt, email, agencyName, withdraws, expiresAt };
}

/** What is known of a send. `retry` only for one that provably did not happen (hard rule 5). */
export type ConfirmationMailVerdict =
  | { readonly result: "sent" }
  | { readonly result: "unknown" | "failed"; readonly reason: string }
  | { readonly result: "retry"; readonly reason: string; readonly retryAfterSeconds?: number };

/** Records the verdict on exactly this attempt, once. `stale`: nothing changed. */
export async function finishConfirmationMail(
  tx: Db,
  f: {
    readonly requestId: string;
    readonly attempt: number;
    readonly verdict: ConfirmationMailVerdict;
  },
): Promise<"recorded" | "stale"> {
  const fn = "finish_confirmation_mail";
  const v = f.verdict;
  const reason = v.result === "sent" ? null : v.reason;
  const after = v.result === "retry" ? (v.retryAfterSeconds ?? null) : null;
  const row = await one(
    tx,
    fn,
    sql`select finish_confirmation_mail(${f.requestId}::uuid, ${f.attempt}::integer, ${v.result},
                                        ${reason}::text, ${after}::integer) as outcome`,
  );
  return oneOf(fn, ["recorded", "stale"] as const, row?.["outcome"]);
}

/** What the link page shows (ADR-034 §3.2, its own allowlist): no id, no address, no payload. */
export interface ConfirmationLinkView {
  readonly type: string;
  readonly checks: readonly {
    readonly check: string;
    readonly result: "pass" | "fail" | "unknown";
    readonly checkedAt: string;
  }[];
  readonly agencyName: string;
  /** Set: the click withdraws the confirmation of this version. Null: it confirms. */
  readonly clientConfirmedVersion: number | null;
  /** The site a `cms.publish_post` was published on, as signed (ADR-034 §3.2); null for every other type. */
  readonly targetHost: string | null;
}

const checkOf = (fn: string, c: unknown): ConfirmationLinkView["checks"][number] => {
  if (typeof c === "object" && c !== null && "check" in c && "result" in c && "checked_at" in c) {
    const { check, result, checked_at: checkedAt } = c;
    if (typeof check === "string" && typeof checkedAt === "string")
      return { check, result: oneOf(fn, ["pass", "fail", "unknown"] as const, result), checkedAt };
  }
  throw new Error(`${fn}: unexpected answer`);
};

/** What the link of the token with this SHA-256 acts on; null for every token that no longer works. */
export async function viewConfirmationLink(
  tx: Db,
  tokenHash: string,
): Promise<ConfirmationLinkView | null> {
  const fn = "confirmation_view";
  const row = await one(tx, fn, sql`select * from confirmation_view(${tokenHash})`);
  if (row === undefined) return null;
  const { type, checks, agency_name: agencyName, client_confirmed_version: version } = row;
  // absent while the database is older than this app
  const targetHost = row["target_host"] ?? null;
  if (
    typeof type !== "string" ||
    !Array.isArray(checks) ||
    typeof agencyName !== "string" ||
    (version !== null && typeof version !== "number") ||
    (targetHost !== null && typeof targetHost !== "string")
  )
    throw new Error(`${fn}: unexpected answer`);
  return {
    type,
    checks: checks.map((c) => checkOf(fn, c)),
    agencyName,
    clientConfirmedVersion: version,
    targetHost,
  };
}

/**
 * The client's click: confirms, or withdraws while a client confirmation is active, and uses the
 * token up. Null for every token that no longer works. No org context: the token is the authority.
 */
export async function confirmByLink(
  tx: Db,
  tokenHash: string,
): Promise<{ readonly withdrawn: boolean; readonly confirmedAt: Date } | null> {
  const fn = "confirmation_confirm";
  const row = await one(tx, fn, sql`select * from confirmation_confirm(${tokenHash})`);
  if (row === undefined) return null;
  const withdrawn = row["withdrawn"];
  if (typeof withdrawn !== "boolean") throw new Error(`${fn}: unexpected answer`);
  return { withdrawn, confirmedAt: timeOf(fn, row["confirmed_at"]) };
}

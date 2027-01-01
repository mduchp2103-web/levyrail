import { createHash, randomBytes } from "node:crypto";
import {
  type ClaimedConfirmationMail,
  type ConfirmationMailVerdict,
  type Db,
  claimConfirmationMail,
  finishConfirmationMail,
} from "@levyrail/db";
import {
  type DeliveryAttempt,
  buildConfirmationLinkEmail,
  classifyDelivery,
} from "@levyrail/notify";
import type { ChatSendReport, EmailSend } from "./chat-send.js";

/**
 * The e-mails of a client's confirmation link (ADR-034 §3.2, step 2; hard rule 5). For each due e-mail:
 * a new token, whose hash is committed with the attempt BEFORE the call; one call; then what is known of
 * it. A claimed e-mail whose fate is not known is never sent again. The token exists only in this
 * process and in the e-mail: never in a log, an error or the database.
 */
export interface ConfirmationMailDeps {
  readonly db: Db;
  readonly email: EmailSend;
  /** `LEVYRAIL_APP_ORIGIN`: `https://app.example.com`, no trailing slash. */
  readonly appOrigin: string;
  /** The loop is stopping: no further e-mail is claimed. */
  readonly stopped?: () => boolean;
}

/** One pass takes at most this many. */
export const CONFIRMATION_MAIL_BATCH = 20;
/** And ends at most this many that will never be sent: no call is made, so they take no place of the 20. */
export const CONFIRMATION_MAIL_ENDED = 500;

/** The fault is the platform's (its key, its domain, its configuration): a person has to mend it. */
const OURS_RETRY_SECONDS = 3600;
const ours = (reason: string): ConfirmationMailVerdict => ({ result: "retry", reason, retryAfterSeconds: OURS_RETRY_SECONDS }); // prettier-ignore

/** Whether a refusal names the recipient's field. Any other wording is taken as a fault of ours. */
const namesRecipient = (a: DeliveryAttempt): boolean =>
  a.outcome === "response" &&
  (a.status === 400 || a.status === 422) &&
  typeof a.body === "object" &&
  a.body !== null &&
  "message" in a.body &&
  typeof a.body.message === "string" &&
  a.body.message.includes("`to`");

const verdictOf = (a: DeliveryAttempt): ConfirmationMailVerdict => {
  const v = classifyDelivery(a);
  // Provably not sent. Only a refused address voids the request at once (§3.2): a fault of ours would
  // void every client's. The database voids it after the fifth attempt that sent nothing.
  if (v.result === "failed" && !namesRecipient(a)) return ours("sender_refused");
  if (v.result === "sent") return { result: "sent" };
  if (v.result === "retry" && v.retryAfterSeconds !== undefined)
    return { result: "retry", reason: v.reason, retryAfterSeconds: v.retryAfterSeconds };
  return { result: v.result, reason: v.reason };
};

async function send(
  deps: ConfirmationMailDeps,
  mail: ClaimedConfirmationMail,
  token: string,
): Promise<ConfirmationMailVerdict> {
  let message: ReturnType<typeof buildConfirmationLinkEmail>;
  try {
    message = buildConfirmationLinkEmail({ ...mail, appOrigin: deps.appOrigin, token });
  } catch {
    return ours("not_built"); // no call was made
  }
  try {
    return verdictOf(
      await deps.email({
        to: mail.email,
        ...message,
        // Each attempt has its own token, so its own body and its own key.
        idempotencyKey: `confirmation-${mail.requestId}-${String(mail.attempt)}`,
      }),
    );
  } catch {
    return { result: "unknown", reason: "no_answer" };
  }
}

/**
 * Writes the verdict, once more when the answer was lost: it is a write of this attempt only, which the
 * database takes once. False: the row stays `unknown`, and is not sent again.
 */
async function recorded(
  db: Db,
  mail: ClaimedConfirmationMail,
  verdict: ConfirmationMailVerdict,
): Promise<boolean> {
  const finish = () =>
    finishConfirmationMail(db, { requestId: mail.requestId, attempt: mail.attempt, verdict });
  try {
    return (await finish()) === "recorded";
  } catch {
    try {
      await finish(); // `stale`: the first one was written, since nothing else finishes this attempt
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * One pass over the due e-mails. It ends at the first one that the provider neither took nor refused for its
 * address: the next would most likely share its fate, and an `unknown` is never sent again. The counts are the whole report: never an address or an org. */
export async function sendConfirmationMails(deps: ConfirmationMailDeps): Promise<ChatSendReport> {
  const report: ChatSendReport = { sent: 0, retry: 0, unknown: 0, failed: 0, unrecorded: 0 };
  let [taken, ended] = [0, 0];
  while (
    taken < CONFIRMATION_MAIL_BATCH &&
    ended < CONFIRMATION_MAIL_ENDED &&
    deps.stopped?.() !== true
  ) {
    const token = randomBytes(16).toString("base64url");
    const hash = createHash("sha256").update(token, "ascii").digest("hex");
    // One statement, committed on its own before the call. If its answer is lost, the e-mail stays
    // `unknown` in the database and this pass ends: nothing is sent.
    const mail = await claimConfirmationMail(deps.db, hash);
    if (mail === null) break;
    if (mail === "ended") {
      report.failed++;
      ended++;
      continue;
    }
    taken++;
    const verdict = await send(deps, mail, token);
    report[(await recorded(deps.db, mail, verdict)) ? verdict.result : "unrecorded"]++;
    if (verdict.result === "unknown" || verdict.result === "retry") break;
  }
  return report;
}

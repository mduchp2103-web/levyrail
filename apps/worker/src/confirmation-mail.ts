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

/** One pass takes at most this many, so that a long queue never holds a stop back. */
export const CONFIRMATION_MAIL_BATCH = 20;

/** The provider refused the platform (its key, its domain), not the address: a person has to mend it. */
const REFUSED_US_RETRY_SECONDS = 3600;

const verdictOf = (a: DeliveryAttempt): ConfirmationMailVerdict => {
  // Provably not sent, and no fault of the request: it is not voided (§3.2 voids for a refused address).
  if (a.outcome === "response" && (a.status === 401 || a.status === 403))
    return { result: "retry", reason: "sender_refused", retryAfterSeconds: REFUSED_US_RETRY_SECONDS }; // prettier-ignore
  const v = classifyDelivery(a);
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
    return { result: "failed", reason: "not_built" }; // no call was made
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
 * One pass over the due e-mails. It ends at the first one that the provider neither took nor refused for its
 * address: the next would most likely share its fate, and an `unknown` is never sent again. The counts are the whole report: never an address or an org. */
export async function sendConfirmationMails(deps: ConfirmationMailDeps): Promise<ChatSendReport> {
  const report: ChatSendReport = { sent: 0, retry: 0, unknown: 0, failed: 0, unrecorded: 0 };
  for (let i = 0; i < CONFIRMATION_MAIL_BATCH && deps.stopped?.() !== true; i++) {
    const token = randomBytes(16).toString("base64url");
    const hash = createHash("sha256").update(token, "ascii").digest("hex");
    // One statement, committed on its own before the call. If its answer is lost, the e-mail stays
    // `unknown` in the database and this pass ends: nothing is sent.
    const mail = await claimConfirmationMail(deps.db, hash);
    if (mail === null) break;
    if (mail === "ended") {
      report.failed++;
      continue;
    }
    const verdict = await send(deps, mail, token);
    try {
      const done = await finishConfirmationMail(deps.db, {
        requestId: mail.requestId,
        attempt: mail.attempt,
        verdict,
      });
      if (done === "recorded") report[verdict.result]++;
      else report.unrecorded++;
    } catch {
      report.unrecorded++; // the row stays `unknown`, and is not sent again
    }
    if (verdict.result === "unknown" || verdict.result === "retry") break;
  }
  return report;
}

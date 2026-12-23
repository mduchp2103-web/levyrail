// The e-mail check that makes an address an alert destination (docs/api-spec-v1.md §4.15; F2 spec
// §5): two session routes of a person of the org. The first sends mail to any address, so it is
// limited before anything is sent (5 per user per hour, 20 per org per day, three open per user:
// the database's counts). The token is 32 random bytes; only its SHA-256 is stored, it travels in
// the link's fragment (never to a server), and it is never logged. Opening the link verifies
// nothing: the dashboard page's button sends the confirm.
import {
  ConfirmEmailCheckRequest,
  CreateEmailCheckRequest,
  EmailCheckAccepted,
  EmailCheckResult,
} from "@levyrail/contracts/api";
import { confirmEmailCheck, startEmailCheck, withOrg } from "@levyrail/db";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import type { EmailMessage, EmailSender } from "../auth/email-sender.js";
import { newToken, tokenHash } from "../auth/identity.js";
import { emailFailureReason } from "../auth/resend-sender.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";
import { signedInPerson } from "./person-session.js";

const MAX_BODY = 1024;
/** Valid 24 hours (§4.15). */
const CHECK_TTL_SECONDS = 86_400;
/** The dashboard page that shows the confirm button; the token follows in the fragment. */
export const EMAIL_CHECK_PAGE = "/settings/approval-channels/email#token=";

export interface EmailCheckRouteDeps {
  readonly emailSender: EmailSender;
  /** The dashboard's origin, e.g. `https://app.levyrail.com`: where the link opens. */
  readonly appOrigin: string;
}

export function emailCheckMessage(to: string, appOrigin: string, token: string): EmailMessage {
  return {
    to,
    subject: "Confirm this address for Levyrail alerts",
    text: `Someone in your Levyrail organization wants alerts sent to this address. To allow it, open this link and press "Confirm". It works once and expires in 24 hours.\n\n${appOrigin}${EMAIL_CHECK_PAGE}${token}\n\nIf you did not expect this, ignore this message: nothing is sent here until the address is confirmed.`,
  };
}

async function jsonBody(c: Context<Env>): Promise<unknown> {
  const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
  const raw = await readBounded(c.req.raw, MAX_BODY);
  if (raw === null) return tooLarge();
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
  }
}

export function registerEmailCheckRoutes(
  app: Hono<Env>,
  deps: ApiDeps,
  mail: EmailCheckRouteDeps,
): void {
  app.post("/v1/notifications/email-checks", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const { orgId, userId } = state.session;
    const json = await jsonBody(c);
    if (json instanceof Response) return json;
    const input = checkBody(CreateEmailCheckRequest, json);
    if (input instanceof Response) return input;
    const email = input.email.toLowerCase();

    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("token generation failed");
    // Committed before anything is sent (hard rule 5).
    const started = await withOrg(deps.db, orgId, (tx) =>
      startEmailCheck(tx, { userId, email, tokenHash: hash, ttlSeconds: CHECK_TTL_SECONDS }),
    );
    if (started === "too_many_open") return problemResponse(c, "too_many_open_checks");
    if ("rateLimited" in started)
      return problemResponse(
        c,
        "rate_limited",
        {},
        { "Retry-After": String(Math.max(1, started.rateLimited.retryAfterSeconds)) },
      );

    // Sent after the commit, without waiting and never again (hard rule 5): a lost message is
    // a new check. Started in a later microtask, so a sender that throws cannot change the answer.
    void Promise.resolve()
      .then(() => mail.emailSender.send(emailCheckMessage(email, mail.appOrigin, token)))
      .catch((e: unknown) => {
        // Never the error itself: it can hold the address or the link. Only the fixed reason of
        // the real sender (a status or "no answer").
        deps.logger?.error(`email check: e-mail provider failed: ${emailFailureReason(e)}`);
      });
    const out = EmailCheckAccepted.safeParse({ expires_at: started.expiresAt.toISOString() });
    if (!out.success) throw new Error("an e-mail check does not match its contract");
    return c.json(out.data, 202);
  });

  app.post("/v1/notifications/email-checks/confirm", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const json = await jsonBody(c);
    if (json instanceof Response) return json;
    const input = checkBody(ConfirmEmailCheckRequest, json);
    if (input instanceof Response) return input;
    const hash = tokenHash(input.token);
    if (hash === null) return problemResponse(c, "not_found");
    const outcome = await withOrg(deps.db, state.session.orgId, (tx) =>
      confirmEmailCheck(tx, { tokenHash: hash }),
    );
    if (outcome === "not_found") return problemResponse(c, "not_found");
    return c.json(EmailCheckResult.parse({ state: "verified" }), 200);
  });
}

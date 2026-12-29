// The signed-in half of a customer's second step (ADR-041 §2.3, §2.5, §2.7, §2.8; proposed):
// status, setup, confirm, disable, recovery codes and the account's requirement. Session only, with
// the CSRF header on every method. The person and the account are the session's (hard rule 2) and
// every decision is the database function's; a route reads the typed code, compares it with what the
// counted try handed out, and passes on which step or recovery code matched.
//
// Nothing typed or made here is ever logged: a log line has the route's name and an SQLSTATE at most
// (a database error's own text can hold the sealed values and the session's hash). No answer repeats
// what was sent. Without a session, `setup` and `confirm` take a `setup` ticket (`ticket-routes.ts`).
import type { ConnectorKey } from "@levyrail/db";
import {
  SecondStepCodeRequest,
  SecondStepConfirmRequest,
  SecondStepConfirmResponse,
  SecondStepRecoveryCodesResponse,
  SecondStepSetupRequest,
  SecondStepSetupResponse,
  SecondStepStatus,
  TwoStepRequirementRequest,
  TwoStepRequirementResponse,
  readSecondStepCode,
} from "@levyrail/contracts/api";
import type { Context, Hono } from "hono";
import type { Env } from "../../auth.js";
import type { ApiDeps } from "../../deps.js";
import { type ActiveSession, signedInPerson } from "../../routes/person-session.js";
import { sqlState } from "../../sql-state.js";
import { problemResponse as codedProblem } from "../../problems.js";
import { problemResponse, unavailable } from "../magic-link-verify.js";
import {
  answerNamesSession,
  newSessionHeaders,
  readSessionView,
  sessionCookiePresent,
  unauthorized,
} from "../session.js";
import { csrfToken, newSessionSecret } from "../session-cookie.js";
import { newRecoveryCodes, newTotpSecret, otpauthUrl, shownRecoveryCode } from "./codes.js";
import { sealSecondStep, sealedCodes } from "./seal.js";
import {
  UNOPENED,
  answer,
  invalidSecondStep,
  matchApp,
  matchCode,
  readBody,
  signInAgain,
  tooManyTries,
} from "./shared.js";
import type { Claim, CodeTry, SecondStepStore } from "./store.js";
import { registerSecondStepVerify } from "./ticket-routes.js";
import type { TicketStore } from "./ticket-store.js";

export interface SecondStepDeps {
  readonly store: SecondStepStore;
  /**
   * The half between the two steps (§2.4): the ticket answers of the first step, `verify`, and
   * `setup` and `confirm` from a ticket. Absent → none of them, so a person with the step on cannot
   * sign in (the first step refuses, never a session). Needs the sign-in routes.
   */
  readonly tickets?: TicketStore;
  /** The sealing key (ADR-041 §3); null: every route that takes a code or makes a secret answers 503. */
  readonly key: ConnectorKey | null;
  /** The name shown in the authenticator app (`secondStepIssuer`). */
  readonly issuer: string;
}

const SIGN_IN_AGAIN = "LRS10";
const NO_SESSION = "LRS11";
const NO_VALID_CODE = "LRS12";

const twoStepRequired = () =>
  problemResponse(403, "two_step_required", "The account requires two-step sign-in", false);

export function registerSecondStepRoutes(
  app: Hono<Env>,
  deps: ApiDeps,
  secondStep: SecondStepDeps,
): void {
  if (deps.session === undefined)
    throw new RangeError(
      "the second-step routes need the session secret (LEVYRAIL_SESSION_SECRET)",
    );
  const { sessionSecret } = deps.session;
  const { store, issuer } = secondStep;

  const tickets =
    secondStep.tickets === undefined
      ? null
      : registerSecondStepVerify(app, deps, secondStep, secondStep.tickets);

  /** The session (with CSRF), then the work; an error of the database becomes its one answer here. */
  const route =
    (label: string, work: (c: Context<Env>, s: ActiveSession) => Promise<Response>) =>
    async (c: Context<Env>): Promise<Response> => {
      // A ticket is read only from a request that names no session and no key (§2.7: never both).
      if (
        tickets !== null &&
        (label === "setup" || label === "confirm") &&
        !sessionCookiePresent(c) &&
        c.req.header("Authorization") === undefined
      )
        return tickets[label](c);
      const state = await signedInPerson(c, deps, { csrf: true });
      if (state instanceof Response) return state;
      try {
        return await work(c, state);
      } catch (e) {
        const code = sqlState(e);
        if (code === SIGN_IN_AGAIN) return signInAgain();
        if (code === NO_SESSION) return unauthorized({ kind: "invalid" });
        if (code === NO_VALID_CODE) return invalidSecondStep();
        // Never the error itself: its parameters hold the sealed values and the session's hash.
        deps.logger?.error(`second step ${label}: failed (${code ?? "no code"})`);
        return unavailable();
      }
    };

  /** `503`, and which case in the log: no key, or a sealed value that does not open (§3). */
  const sealed503 = (what: "no key" | "a sealed value does not open"): Response => {
    deps.logger?.error(`second step: ${what}`);
    return unavailable();
  };
  const withKey =
    (work: (c: Context<Env>, s: ActiveSession, key: ConnectorKey) => Promise<Response>) =>
    (c: Context<Env>, s: ActiveSession): Promise<Response> =>
      secondStep.key === null ? Promise.resolve(sealed503("no key")) : work(c, s, secondStep.key);

  const refusedTry = (t: Exclude<CodeTry, { kind: "ok" }>): Response =>
    t.kind === "throttled" ? tooManyTries(t.retryAfterSeconds) : invalidSecondStep();

  /** A current code of the active step (§2.3): counted first, whatever was typed, then compared. */
  const currentCode = async (
    key: ConnectorKey,
    s: ActiveSession,
    typed: string,
  ): Promise<Claim | Response> => {
    const read = readSecondStepCode(typed);
    const t = await store.tryCode(s, read.kind);
    if (t.kind !== "ok") return refusedTry(t);
    const claim = matchCode(key, s.session.personId, t, read);
    if (claim === UNOPENED) return sealed503("a sealed value does not open");
    return claim ?? invalidSecondStep();
  };

  app.get(
    "/v1/auth/second-step",
    route("status", async (_c, s) => {
      const r = await store.status(s);
      if (r === null) return unauthorized({ kind: "invalid" });
      return answer(SecondStepStatus, {
        enabled: r.enabled,
        recovery_codes_left: r.recoveryCodesLeft,
      });
    }),
  );

  app.post(
    "/v1/auth/second-step/setup",
    route(
      "setup",
      withKey(async (c, s, key) => {
        const body = await readBody(c, SecondStepSetupRequest);
        if (body instanceof Response) return body;
        // A `setup` ticket is a credential of its own, never next to a session (§2.7).
        if (body.ticket !== undefined) return invalidSecondStep();
        const claim = body.code === undefined ? null : await currentCode(key, s, body.code);
        if (claim instanceof Response) return claim;
        const secret = newTotpSecret();
        const bytes = sealSecondStep(key, s.session.personId, { secret: true }, secret);
        // The database decides who needs a fresh sign-in and who a code (LRS10, LRS12).
        await store.begin(s, { bytes, keyId: key.id }, claim);
        return answer(SecondStepSetupResponse, {
          secret,
          otpauth_url: otpauthUrl(issuer, secret),
        });
      }),
    ),
  );

  app.post(
    "/v1/auth/second-step/confirm",
    route(
      "confirm",
      withKey(async (c, s, key) => {
        const body = await readBody(c, SecondStepConfirmRequest);
        if (body instanceof Response) return body;
        if (body.ticket !== undefined) return invalidSecondStep();
        const read = readSecondStepCode(body.code);
        const t = await store.tryCode(s, "pending");
        if (t.kind !== "ok") return refusedTry(t);
        if (read.kind !== "app" || !read.well_formed) return invalidSecondStep();
        const step = matchApp(key, s.session.personId, t, read.code);
        if (step === UNOPENED) return sealed503("a sealed value does not open");
        if (step === null || t.sealed === null) return invalidSecondStep();

        // What the answer shows is read before the change: after it, this answer is the only holder
        // of the recovery codes and of the new session's secret, so nothing may fail in between.
        const view = await readSessionView(deps.db, {
          sessionId: s.sessionId,
          secretHash: s.secretHash,
          orgId: s.session.orgId,
          userId: s.session.userId,
        });
        if (view === null) return unauthorized({ kind: "invalid" });
        const codes = newRecoveryCodes();
        const { secret, secretHash: newSecretHash } = newSessionSecret();
        const sessionId = await store.confirm(s, {
          newSecretHash,
          pending: t.sealed.bytes,
          step,
          codes: sealedCodes(key, s.session.personId, codes),
          keyId: key.id,
        });
        if (sessionId === null) return invalidSecondStep();

        // §2.8: the old session is revoked and this one ends when it would have.
        const { expiresAt } = s.session;
        answerNamesSession(c, sessionSecret, sessionId);
        return answer(
          SecondStepConfirmResponse,
          {
            recovery_codes: codes.map(shownRecoveryCode),
            session: {
              ...view,
              csrf_token: csrfToken(sessionSecret, sessionId),
              expires_at: expiresAt.toISOString(),
            },
          },
          newSessionHeaders(sessionSecret, { sessionId, secret, expiresAt }),
        );
      }),
    ),
  );

  app.post(
    "/v1/auth/second-step/disable",
    route(
      "disable",
      withKey(async (c, s, key) => {
        const body = await readBody(c, SecondStepCodeRequest);
        if (body instanceof Response) return body;
        const claim = await currentCode(key, s, body.code);
        if (claim instanceof Response) return claim;
        switch (await store.disable(s, claim)) {
          case "ok":
            // The row and its codes are deleted (§3).
            return answer(SecondStepStatus, { enabled: false, recovery_codes_left: 0 });
          case "required":
            return twoStepRequired();
          case "wrong_code":
            return invalidSecondStep();
          case "no_session":
            return unauthorized({ kind: "invalid" });
        }
      }),
    ),
  );

  app.post(
    "/v1/auth/second-step/recovery-codes",
    route(
      "recovery codes",
      withKey(async (c, s, key) => {
        const body = await readBody(c, SecondStepCodeRequest);
        if (body instanceof Response) return body;
        const claim = await currentCode(key, s, body.code);
        if (claim instanceof Response) return claim;
        const codes = newRecoveryCodes();
        if (
          !(await store.newRecoveryCodes(
            s,
            claim,
            sealedCodes(key, s.session.personId, codes),
            key.id,
          ))
        )
          return invalidSecondStep();
        return answer(SecondStepRecoveryCodesResponse, {
          recovery_codes: codes.map(shownRecoveryCode),
        });
      }),
    ),
  );

  app.put(
    "/v1/account/two-step-requirement",
    route(
      "requirement",
      withKey(async (c, s, key) => {
        const body = await readBody(c, TwoStepRequirementRequest);
        if (body instanceof Response) return body;
        const claim = await currentCode(key, s, body.code);
        if (claim instanceof Response) return claim;
        // The account is the parent of the session's org and only its holder may (§2.7): the
        // function's check, answered as `POST /v1/clients` answers it.
        switch (await store.setRequired(s, body.required, claim)) {
          case "ok":
            return answer(TwoStepRequirementResponse, { required: body.required });
          case "not_holder":
            return codedProblem(c, "not_account_holder", {}, { "Cache-Control": "no-store" });
          case "wrong_code":
            return invalidSecondStep();
          case "no_session":
            return unauthorized({ kind: "invalid" });
        }
      }),
    ),
  );
}

// The signed-in half of a customer's second step (ADR-041 §2.3, §2.5, §2.7, §2.8; proposed):
// status, setup, confirm, disable, recovery codes and the account's requirement. Session only, with
// the CSRF header on every method. The person and the account are the session's (hard rule 2) and
// every decision is the database function's; a route reads the typed code, compares it with what the
// counted try handed out, and passes on which step or recovery code matched.
//
// Nothing typed or made here is ever logged: a log line has the route's name and an SQLSTATE at most
// (a database error's own text can hold the sealed values and the session's hash). No answer repeats
// what was sent. The ticket half (§2.4, and a `setup` ticket) is not here yet.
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
import type { z } from "zod";
import type { Env } from "../../auth.js";
import type { ApiDeps } from "../../deps.js";
import { readBounded } from "../../routes/actions.js";
import { type ActiveSession, signedInPerson } from "../../routes/person-session.js";
import { sqlState } from "../../sql-state.js";
import { MAX_BODY, badRequest, problemResponse, unavailable } from "../magic-link-verify.js";
import { refusal } from "../rate-limit.js";
import {
  answerNamesSession,
  newSessionHeaders,
  readSessionView,
  unauthorized,
} from "../session.js";
import { csrfToken, newSessionSecret, safeEqual } from "../session-cookie.js";
import { STEP_SECONDS, base32Decode, matchingStep } from "../totp.js";
import { newRecoveryCodes, newTotpSecret, otpauthUrl, shownRecoveryCode } from "./codes.js";
import { openSecondStep, sealSecondStep } from "./seal.js";
import { type Claim, type CodeTry, type SecondStepStore, TRY_WINDOW_SECONDS } from "./store.js";

export interface SecondStepDeps {
  readonly store: SecondStepStore;
  /** The sealing key (ADR-041 §3); null: every route that takes a code or makes a secret answers 503. */
  readonly key: ConnectorKey | null;
  /** The name shown in the authenticator app (`secondStepIssuer`). */
  readonly issuer: string;
}

const SIGN_IN_AGAIN = "LRS10";
const NO_SESSION = "LRS11";
const NO_VALID_CODE = "LRS12";
/** Tries per person in one window (ADR-041 §2.3), as the `RateLimit-*` headers name it. */
const TRIES = 5;

/** The one answer for every refused code (§2.4 point 6): the same body and headers, whatever failed. */
const invalidSecondStep = () =>
  problemResponse(400, "invalid_second_step", "The code is not valid", false);
const signInAgain = () => problemResponse(403, "sign_in_again", "Sign in again to do this", false);

const tooManyTries = (retryAfterSeconds: number) => {
  const reset = String(Math.min(TRY_WINDOW_SECONDS, Math.max(1, retryAfterSeconds)));
  return refusal("rate_limited", {
    "Retry-After": reset,
    "RateLimit-Limit": String(TRIES),
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": reset,
  });
};

/** An answer checked against its contract; the error names no value (a zod error could). */
function answer<T>(schema: z.ZodType<T>, body: T, headers?: Headers): Response {
  if (!schema.safeParse(body).success)
    throw new Error("a second-step answer does not match its contract");
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: headers ?? { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** A closed JSON body, or a `400` that repeats nothing of it. */
async function readBody<T>(c: Context<Env>, schema: z.ZodType<T>): Promise<T | Response> {
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return badRequest("body too large");
  const raw = await readBounded(c.req.raw, MAX_BODY);
  if (raw === null) return badRequest("body too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return badRequest("body is not JSON");
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : badRequest("the body does not have the expected fields");
}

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

  /** The session (with CSRF), then the work; an error of the database becomes its one answer here. */
  const route =
    (label: string, work: (c: Context<Env>, s: ActiveSession) => Promise<Response>) =>
    async (c: Context<Env>): Promise<Response> => {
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

  /** The step of a sealed secret whose code this is; null for none, a Response when it does not open. */
  const stepOf = (
    key: ConnectorKey,
    s: ActiveSession,
    t: Extract<CodeTry, { kind: "ok" }>,
    code: string,
  ): number | null | Response => {
    if (t.sealed === null) return null;
    const text = openSecondStep(key, s.session.personId, { secret: true }, t.sealed);
    const secret = text === null ? null : base32Decode(text);
    if (secret === null) return sealed503("a sealed value does not open");
    // The database's step, not this process's clock (§2.4 point 10).
    return matchingStep(secret, code, t.dbStep * STEP_SECONDS * 1000);
  };

  /** A current code of the active step (§2.3): counted first, whatever was typed, then compared. */
  const currentCode = async (
    key: ConnectorKey,
    s: ActiveSession,
    typed: string,
  ): Promise<Claim | Response> => {
    const read = readSecondStepCode(typed);
    const t = await store.tryCode(s, read.kind);
    if (t.kind !== "ok") return refusedTry(t);
    if (!read.well_formed) return invalidSecondStep();
    if (read.kind === "app") {
      const step = stepOf(key, s, t, read.code);
      if (step instanceof Response) return step;
      return step === null ? invalidSecondStep() : { step };
    }
    // Every unused code is opened and compared, whichever matches (§2.4 point 5).
    let found: number | null = null;
    let unopened = false;
    for (const r of t.recovery) {
      const plain = openSecondStep(key, s.session.personId, { recoveryN: r.n }, r);
      if (plain === null) unopened = true;
      else if (safeEqual(plain, read.code)) found = r.n;
    }
    if (unopened) return sealed503("a sealed value does not open");
    return found === null ? invalidSecondStep() : { recoveryN: found };
  };

  const sealedCodes = (key: ConnectorKey, s: ActiveSession, codes: readonly string[]): Buffer[] =>
    codes.map((code, i) => sealSecondStep(key, s.session.personId, { recoveryN: i + 1 }, code));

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
        const step = stepOf(key, s, t, read.code);
        if (step instanceof Response) return step;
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
          codes: sealedCodes(key, s, codes),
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
        // False too while an account of the person requires the step: the function does not say which.
        if (!(await store.disable(s, claim))) return invalidSecondStep();
        // The row and its codes are deleted (§3).
        return answer(SecondStepStatus, { enabled: false, recovery_codes_left: 0 });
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
        if (!(await store.newRecoveryCodes(s, claim, sealedCodes(key, s, codes), key.id)))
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
        // function's check, and the same answer as a wrong code.
        if (!(await store.setRequired(s, body.required, claim))) return invalidSecondStep();
        return answer(TwoStepRequirementResponse, { required: body.required });
      }),
    ),
  );
}

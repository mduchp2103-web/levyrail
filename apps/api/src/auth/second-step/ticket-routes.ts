// The half of a sign-in between its two steps (ADR-041 §2.4, §2.7; proposed): `verify`, and `setup`
// and `confirm` from a `setup` ticket. No session: the ticket in the body and its browser's cookie
// are the credential, both needed, and the database finds the person, the account and the org by
// them (hard rule 2). The cookie is SameSite=Strict and the ticket is in no cookie or address, so
// there is no CSRF header.
//
// Not counted per address (§2.4 point 5, until ADR-005 §13 is done): the database counts per person
// and per ticket. No ticket, code, secret or cookie is logged: a log line has the route's name and
// an SQLSTATE at most, and no answer repeats what was sent.
import type { ConnectorKey } from "@levyrail/db";
import {
  SecondStepConfirmRequest,
  SecondStepConfirmResponse,
  SecondStepSetupRequest,
  SecondStepSetupResponse,
  SecondStepVerifyRequest,
  VerifyResponse,
  readSecondStepCode,
} from "@levyrail/contracts/api";
import type { Context, Hono } from "hono";
import type { Env } from "../../auth.js";
import type { ApiDeps } from "../../deps.js";
import { sqlState } from "../../sql-state.js";
import { badRequest, newSessionResponse, unavailable } from "../magic-link-verify.js";
import { ipSubjectHash, nodeSocketAddress, positiveInt } from "../rate-limit.js";
import { requestClientIp } from "../request-address.js";
import { SESSION_TTL_SECONDS, accountLocked, unauthorized } from "../session.js";
import { newSessionSecret } from "../session-cookie.js";
import { newRecoveryCodes, newTotpSecret, otpauthUrl, shownRecoveryCode } from "./codes.js";
import { sealSecondStep, sealedCodes } from "./seal.js";
import {
  UNOPENED,
  answer,
  invalidSecondStep,
  matchApp,
  matchCode,
  readBody,
  readJson,
  shaped,
  tooManyTries,
} from "./shared.js";
import { SECOND_STEP_COOKIE_CLEAR, ticketCredential } from "./ticket.js";
import type { TicketStore, TicketTry } from "./ticket-store.js";

const ACCOUNT_LOCKED = "LRS02";
const IDENTITY_CONFLICT = "LRS03";

type Handler = (c: Context<Env>) => Promise<Response>;

/** Registers `verify`; answers `setup` and `confirm` of a request without a session. */
export function registerSecondStepVerify(
  app: Hono<Env>,
  deps: ApiDeps,
  o: { readonly key: ConnectorKey | null; readonly issuer: string },
  tickets: TicketStore,
): { readonly setup: Handler; readonly confirm: Handler } {
  const auth = deps.auth;
  if (auth === undefined || "disabled" in auth || auth.verify === undefined)
    throw new RangeError("the ticket half of the second step needs the sign-in routes");
  if (deps.session === undefined)
    throw new RangeError("the ticket half needs the session secret (LEVYRAIL_SESSION_SECRET)");
  const { sessionSecret } = deps.session;
  const hops = positiveInt("trustedProxyHops", auth.trustedProxyHops ?? 0, 0);
  const socketAddress = auth.socketAddress ?? nodeSocketAddress;

  const failed = (label: string, what: string): Response => {
    deps.logger?.error(`second step ${label}: ${what}`);
    return unavailable();
  };
  /** With the key, and an error of the database turned into its one answer. */
  const guarded =
    (label: string, work: (c: Context<Env>, key: ConnectorKey) => Promise<Response>): Handler =>
    async (c) => {
      if (o.key === null) return failed(label, "no key");
      try {
        return await work(c, o.key);
      } catch (e) {
        const code = sqlState(e);
        if (code === ACCOUNT_LOCKED) return accountLocked();
        // Everything was rolled back (§2.4 point 5b).
        if (code === IDENTITY_CONFLICT) return invalidSecondStep();
        // Never the error itself: its parameters hold hashes and sealed values.
        return failed(label, `failed (${code ?? "no code"})`);
      }
    };
  const refusedTry = (t: Exclude<TicketTry, { kind: "ok" }>): Response =>
    t.kind === "throttled" ? tooManyTries(t.retryAfterSeconds) : invalidSecondStep();

  /** What a new session needs, read before the try is counted; null: no client address. */
  const newSession = (c: Context<Env>) => {
    const ip = requestClientIp(c, {
      source: auth.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: deps.logger,
    });
    if (ip === null) return null;
    const { secret, secretHash } = newSessionSecret();
    const ipHmac = ipSubjectHash(auth.ipHashKey, ip);
    return { secret, row: { secretHash, ipHmac, ttlSeconds: SESSION_TTL_SECONDS } };
  };
  const credential = (c: Context<Env>, ticket: string) =>
    ticketCredential(ticket, c.req.header("Cookie"));
  const viewDeps = {
    db: deps.db,
    sessionSecret,
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
  };

  /**
   * The body of `setup` or `confirm` without a session. No `ticket` in it: there is no credential at
   * all, which is `401` as before, whatever else the body is.
   */
  const ticketBody = async (c: Context<Env>): Promise<{ readonly json: unknown } | Response> => {
    const body = await readJson(c);
    const named =
      !(body instanceof Response) &&
      typeof body.json === "object" &&
      body.json !== null &&
      "ticket" in body.json;
    return named ? body : unauthorized({ kind: "none" });
  };

  app.post(
    "/v1/auth/second-step/verify",
    guarded("verify", async (c, key) => {
      if (c.req.header("Authorization") !== undefined)
        return badRequest("this route takes no credential");
      if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
        return badRequest("Content-Type must be application/json");
      const body = await readBody(c, SecondStepVerifyRequest);
      if (body instanceof Response) return body;
      const session = newSession(c);
      if (session === null) return failed("verify", "client address unavailable");
      const who = credential(c, body.ticket);
      if (who === null) return invalidSecondStep();

      const read = readSecondStepCode(body.code);
      const t = await tickets.tryCode(who, "verify", read.kind);
      if (t.kind !== "ok") return refusedTry(t);
      const claim = matchCode(key, t.personId, t, read);
      if (claim === UNOPENED) return failed("verify", "a sealed value does not open");
      if (claim === null) return invalidSecondStep();

      const signedIn = await tickets.finish(who, t.ticketId, claim, session.row);
      if (signedIn === null) return invalidSecondStep();
      const r = await newSessionResponse(
        viewDeps,
        signedIn,
        session.secret,
        session.row.secretHash,
        undefined,
        "second step verify",
      );
      r.headers.append("Set-Cookie", SECOND_STEP_COOKIE_CLEAR);
      return r;
    }),
  );

  return {
    setup: guarded("setup by ticket", async (c, key) => {
      const raw = await ticketBody(c);
      if (raw instanceof Response) return raw;
      const body = shaped(SecondStepSetupRequest, raw.json);
      if (body instanceof Response) return body;
      const who = credential(c, body.ticket ?? "");
      const personId = who === null ? null : await tickets.setupPerson(who);
      if (who === null || personId === null) return invalidSecondStep();
      const secret = newTotpSecret();
      const bytes = sealSecondStep(key, personId, { secret: true }, secret);
      // The ticket is judged again here, under the person's lock.
      if (!(await tickets.setup(who, { bytes, keyId: key.id }))) return invalidSecondStep();
      return answer(SecondStepSetupResponse, {
        secret,
        otpauth_url: otpauthUrl(o.issuer, secret),
      });
    }),

    confirm: guarded("confirm by ticket", async (c, key) => {
      const raw = await ticketBody(c);
      if (raw instanceof Response) return raw;
      const body = shaped(SecondStepConfirmRequest, raw.json);
      if (body instanceof Response) return body;
      const session = newSession(c);
      if (session === null) return failed("confirm by ticket", "client address unavailable");
      const who = credential(c, body.ticket ?? "");
      if (who === null) return invalidSecondStep();

      const read = readSecondStepCode(body.code);
      // Counted as a try of the pending app's code, whatever was typed.
      const t = await tickets.tryCode(who, "setup", "app");
      if (t.kind !== "ok") return refusedTry(t);
      if (read.kind !== "app" || !read.well_formed) return invalidSecondStep();
      const step = matchApp(key, t.personId, t, read.code);
      if (step === UNOPENED) return failed("confirm by ticket", "a sealed value does not open");
      if (step === null || t.sealed === null) return invalidSecondStep();

      const codes = newRecoveryCodes();
      const signedIn = await tickets.confirm(
        who,
        t.ticketId,
        {
          pending: t.sealed.bytes,
          step,
          codes: sealedCodes(key, t.personId, codes),
          keyId: key.id,
        },
        session.row,
      );
      if (signedIn === null) return invalidSecondStep();
      const r = await newSessionResponse(
        viewDeps,
        signedIn,
        session.secret,
        session.row.secretHash,
        undefined,
        "second step confirm by ticket",
      );
      r.headers.append("Set-Cookie", SECOND_STEP_COOKIE_CLEAR);
      // The session could not be read and was ended: the step is on and the app works, so the
      // person signs in with it and asks for new recovery codes.
      if (r.status !== 200) return r;
      return answer(
        SecondStepConfirmResponse,
        {
          recovery_codes: codes.map(shownRecoveryCode),
          session: VerifyResponse.parse(await r.json()),
        },
        r.headers,
      );
    }),
  };
}

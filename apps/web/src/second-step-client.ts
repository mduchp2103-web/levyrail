/**
 * The two-step screens joined to C3's contract (ADR-041; packages/contracts/src/api/second-step.ts
 * and api-spec "second-step" on C3's branch). Every request goes through `ApiClient`, so the CSRF
 * header, the session tag and the problems are api.ts's; an answer of another shape is
 * `ApiProblem` `invalid_response` and nothing is shown from it. No body names a person or org.
 * `verify` and `confirm` answer with a new session: `SESSION_ASK` in api.ts adopts its tag.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type {
  RecoveryCodes,
  SecondStepApi,
  SecondStepEnrolApi,
  SecondStepSetup,
  SecondStepSignInApi,
  SecondStepStatus,
} from "./second-step.js";

const BASE = "/v1/auth/second-step";

const unreadable = (status = 200) => new ApiProblem({ status, code: "invalid_response" });

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function readStatus(x: unknown): SecondStepStatus {
  if (
    !isObject(x) ||
    typeof x["enabled"] !== "boolean" ||
    typeof x["recovery_codes_left"] !== "number" ||
    !Number.isInteger(x["recovery_codes_left"]) ||
    x["recovery_codes_left"] < 0
  )
    throw unreadable();
  return { enabled: x["enabled"], recovery_codes_left: x["recovery_codes_left"] };
}

function readSetup(x: unknown): SecondStepSetup {
  if (
    !isObject(x) ||
    typeof x["secret"] !== "string" ||
    x["secret"] === "" ||
    typeof x["otpauth_url"] !== "string" ||
    !x["otpauth_url"].startsWith("otpauth://totp/")
  )
    throw unreadable();
  return { secret: x["secret"], otpauth_url: x["otpauth_url"] };
}

/** The codes as the server sends them (with dashes); the screens show them as they are. */
function readCodes(x: unknown): RecoveryCodes {
  const codes = isObject(x) ? x["recovery_codes"] : undefined;
  if (
    !Array.isArray(codes) ||
    codes.length === 0 ||
    !codes.every((c): c is string => typeof c === "string" && c !== "")
  )
    throw unreadable();
  return { recovery_codes: codes };
}

/** The confirm answer carries the new session as well; the screens need only the codes. */
function readConfirm(x: unknown): RecoveryCodes {
  if (!isObject(x) || !isObject(x["session"])) throw unreadable();
  return readCodes(x);
}

/** The settings side, from a session. */
export function secondStepApi(client: ApiClient): SecondStepApi {
  return {
    status: async () => readStatus(await client.request<unknown>("GET", BASE)),
    setup: async (code) =>
      readSetup(
        await client.request<unknown>("POST", `${BASE}/setup`, code === undefined ? {} : { code }),
      ),
    confirm: async (code) =>
      readConfirm(await client.request<unknown>("POST", `${BASE}/confirm`, { code })),
    disable: async (code) => {
      await client.request<unknown>("POST", `${BASE}/disable`, { code });
    },
    newRecoveryCodes: async (code) =>
      readCodes(await client.request<unknown>("POST", `${BASE}/recovery-codes`, { code })),
  };
}

/** Enrolment required by the account: a setup ticket in place of a session (ADR-041 §2.7). */
export function secondStepEnrolApi(client: ApiClient): SecondStepEnrolApi {
  return {
    setup: async (ticket) =>
      readSetup(await client.request<unknown>("POST", `${BASE}/setup`, { ticket })),
    confirm: async (ticket, code) =>
      readConfirm(await client.request<unknown>("POST", `${BASE}/confirm`, { code, ticket })),
  };
}

/** The sign-in side: the ticket and its cookie, no session yet; the answer is a session. */
export function secondStepSignInApi(client: ApiClient): SecondStepSignInApi {
  return {
    verify: async (ticket, code) => {
      const answer = await client.request<unknown>("POST", `${BASE}/verify`, { ticket, code });
      if (!isObject(answer)) throw unreadable();
    },
  };
}

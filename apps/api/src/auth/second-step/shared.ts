// What the signed-in half (`routes.ts`) and the ticket half (`ticket-routes.ts`) of the second step
// share: the uniform answers, the body, and the comparison of a typed code with what a counted try
// handed out (ADR-041 §2.4 points 5 and 6). Nothing here logs.
import type { ConnectorKey } from "@levyrail/db";
import type { readSecondStepCode } from "@levyrail/contracts/api";
import type { Context } from "hono";
import type { z } from "zod";
import type { Env } from "../../auth.js";
import { readBounded } from "../../routes/actions.js";
import { MAX_BODY, badRequest, problemResponse } from "../magic-link-verify.js";
import { refusal } from "../rate-limit.js";
import { safeEqual } from "../session-cookie.js";
import { STEP_SECONDS, base32Decode, matchingStep } from "../totp.js";
import { openSecondStep } from "./seal.js";
import type { Claim, CodeTry } from "./store.js";

/** Tries per person in one window (ADR-041 §2.3), as the `RateLimit-*` headers name it. */
const TRIES = 5;

/** The one answer for every refused code (§2.4 point 6): the same body and headers, whatever failed. */
export const invalidSecondStep = () =>
  problemResponse(400, "invalid_second_step", "The code is not valid", false);

/** `setup` with an old sign-in (§2.3) and a client switch without the step (§2.7). */
export const signInAgain = () =>
  problemResponse(403, "sign_in_again", "Sign in again to do this", false);

export const tooManyTries = (retryAfterSeconds: number) => {
  const reset = String(Math.max(1, retryAfterSeconds));
  return refusal("rate_limited", {
    "Retry-After": reset,
    "RateLimit-Limit": String(TRIES),
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": reset,
  });
};

/** An answer checked against its contract; the error names no value (a zod error could). */
export function answer<T>(schema: z.ZodType<T>, body: T, headers?: Headers): Response {
  if (!schema.safeParse(body).success)
    throw new Error("a second-step answer does not match its contract");
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: headers ?? { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** The JSON of a body, or a `400` that repeats nothing of it. */
export async function readJson(c: Context<Env>): Promise<{ readonly json: unknown } | Response> {
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return badRequest("body too large");
  const raw = await readBounded(c.req.raw, MAX_BODY);
  if (raw === null) return badRequest("body too large");
  try {
    return { json: JSON.parse(raw) as unknown };
  } catch {
    return badRequest("body is not JSON");
  }
}

/** The closed shape of a body, or a `400` that repeats nothing of it. */
export function shaped<T>(schema: z.ZodType<T>, json: unknown): T | Response {
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : badRequest("the body does not have the expected fields");
}

export async function readBody<T>(c: Context<Env>, schema: z.ZodType<T>): Promise<T | Response> {
  const body = await readJson(c);
  return body instanceof Response ? body : shaped(schema, body.json);
}

/** A sealed value that does not open: `503` for that person, never "wrong code" (§3). */
export const UNOPENED = "unopened";
type Tried = Extract<CodeTry, { kind: "ok" }>;

/** The step of the try's sealed secret whose code this is; null for none. */
export function matchApp(
  key: ConnectorKey,
  personId: string,
  t: Tried,
  code: string,
): number | null | typeof UNOPENED {
  if (t.sealed === null) return null;
  const text = openSecondStep(key, personId, { secret: true }, t.sealed);
  const secret = text === null ? null : base32Decode(text);
  if (secret === null) return UNOPENED;
  // The database's step, not this process's clock (§2.4 point 10).
  return matchingStep(secret, code, t.dbStep * STEP_SECONDS * 1000);
}

/** What a typed code of the active step claims; null when it is no code of this person. */
export function matchCode(
  key: ConnectorKey,
  personId: string,
  t: Tried,
  read: ReturnType<typeof readSecondStepCode>,
): Claim | null | typeof UNOPENED {
  if (!read.well_formed) return null;
  if (read.kind === "app") {
    const step = matchApp(key, personId, t, read.code);
    return step === null || step === UNOPENED ? step : { step };
  }
  // Every unused code is opened and compared, whichever matches (§2.4 point 5).
  let found: number | null = null;
  let unopened = false;
  for (const r of t.recovery) {
    const plain = openSecondStep(key, personId, { recoveryN: r.n }, r);
    if (plain === null) unopened = true;
    else if (safeEqual(plain, read.code)) found = r.n;
  }
  if (unopened) return UNOPENED;
  return found === null ? null : { recoveryN: found };
}

// `POST /v1/auth/sign-in-code/verify` (ADR-005b §2.2): the six-digit code of the sign-in e-mail,
// typed on the page that asked for it. The tenant is never in the request (hard rule 2): the address
// finds the person and the person's org comes from the account.
import { z } from "zod";
import { verifySignInCode } from "@levyrail/db";
import type { Context, Hono } from "hono";
import { readBounded } from "../routes/actions.js";
import { halfBudgetDeadline, limitToDeadline, requestStartedAt } from "../request-budget.js";
import { keyedHash, normalizeEmail } from "./identity.js";
import {
  HOUR,
  MAX_BODY,
  type VerifyDeps,
  badRequest,
  newSessionResponse,
  problemResponse,
  signInErrorResponse,
  unavailable,
} from "./magic-link-verify.js";
import {
  createCounter,
  ipSubject,
  ipSubjectHash,
  nodeSocketAddress,
  positiveInt,
  tooMany,
} from "./rate-limit.js";
import { isSignInCode, signInCodeHmac } from "./sign-in-code.js";
import { newSessionSecret } from "./session-cookie.js";
import { SESSION_TTL_SECONDS } from "./session.js";
import type { SignInCodeCounter } from "../signin-code-counter.js";
import { requestClientIp } from "./request-address.js";

/** The body: exactly an address and a code, nothing else (a tenant or a user in it is refused). */
const SignInCodeVerifyRequest = z.strictObject({ email: z.string(), code: z.string() });

/**
 * Every refusal is this one answer (ADR-005b §2.2): an unknown address, no live code, an expired,
 * used, wrong or voided code, and the address' ten wrong codes of the day spent. The same body and
 * headers for all of them.
 */
const invalidCode = () =>
  problemResponse(400, "invalid_code", "The sign-in code is not valid", false);

/**
 * `POST /v1/auth/sign-in-code/verify`. No credential and no human check (the request for the code
 * already passed it). It counts in the **same per-IP bucket as the link's verify** (ADR-005 §2.5),
 * so the two routes together never give one IP more than 30 tries an hour. One database function
 * compares, counts and consumes together; a wrong code is counted and committed by it.
 * Every `400 invalid_code` also goes to `counter`, the hour's count the probe reads on `/ready`
 * (ADR-005b §8, issue #2235): the number only, no address, code, IP or tenant.
 */
export function registerSignInCodeVerify(
  app: Hono,
  deps: VerifyDeps,
  counter: SignInCodeCounter,
): void {
  if (Buffer.byteLength(deps.sessionSecret, "utf8") < 32)
    throw new RangeError("LEVYRAIL_SESSION_SECRET must be at least 32 bytes");
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const hops = positiveInt("trustedProxyHops", deps.trustedProxyHops ?? 0, 0);
  positiveInt("signupsPerIpDay", deps.signupsPerIpDay);
  const signupsOpen = deps.signupsOpen ?? true;
  if (deps.freeBudgetMicros < 1n) throw new RangeError("freeBudgetMicros must be positive");
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  // The bucket is the link's (`verify_ip:<hash>`), counted in the database: two counters of two
  // routes add up there.
  const countVerify = createCounter(deps.db, {
    windowSeconds: HOUR,
    max: positiveInt("verifyIpPerHour", deps.verifyIpPerHour ?? 30),
    budgetMs: positiveInt("hitTimeoutMs", deps.hitTimeoutMs ?? 2_000),
    clock: () => new Date(),
  });

  app.post("/v1/auth/sign-in-code/verify", async (c: Context) => {
    const deadline = halfBudgetDeadline(requestStartedAt(c), deps.timeoutMs);
    if (c.req.header("Authorization") !== undefined)
      return badRequest("this route takes no credential");
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return badRequest("Content-Type must be application/json");
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY)
      return badRequest("body too large");
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return badRequest("body too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return badRequest("body is not JSON");
    }
    const parsed = SignInCodeVerifyRequest.safeParse(body);
    if (!parsed.success) return badRequest("expected only email and code");
    // The shape of the code and of the address is the last answer that depends on the input.
    const email = normalizeEmail(parsed.data.email);
    if (email === null) return badRequest("email is not a valid address");
    if (!isSignInCode(parsed.data.code)) return badRequest("code must be six digits");
    const code = parsed.data.code;

    const ip = requestClientIp(c, {
      source: deps.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: deps.logger,
    });
    if (ip === null) {
      deps.logger?.error("sign-in code verify: client address unavailable");
      return unavailable();
    }
    // The per-IP hourly limit, before any auth-pool work: every guess costs a statement.
    const hit = await countVerify(`verify_ip:${keyedHash(deps.ipHashKey, "ip", ipSubject(ip))}`);
    if (hit === "error" || hit === "late") {
      deps.logger?.error("sign-in code verify: rate-limit counter unavailable");
      return unavailable();
    }
    if (!hit.allowed) return tooMany(hit, new Date(), HOUR);

    const { secret, secretHash } = newSessionSecret();
    let signedIn: Awaited<ReturnType<typeof verifySignInCode>>;
    try {
      // READ COMMITTED, and a refusal is a returned `null`, not an error: the wrong-code count the
      // function wrote commits with the transaction.
      signedIn = await deps.authDb.transaction(
        async (tx) => {
          await limitToDeadline(tx, deadline);
          return verifySignInCode(tx, {
            email,
            codeHmac: signInCodeHmac(deps.sessionSecret, email, code),
            addressHmac: keyedHash(deps.ipHashKey, "email", email),
            sessionSecretHash: secretHash,
            ipHmac: ipSubjectHash(deps.ipHashKey, ip),
            sessionTtlSeconds: SESSION_TTL_SECONDS,
            signupsPerIpDay: signupsOpen ? deps.signupsPerIpDay : 0,
            budgetLimitMicros: deps.freeBudgetMicros,
            budgetCurrency: "USD",
          });
        },
        { isolationLevel: "read committed" },
      );
    } catch (e) {
      return signInErrorResponse(e, {
        signupsOpen,
        signupsPerIpDay: deps.signupsPerIpDay,
        label: "sign-in code verify",
        ...(deps.logger === undefined ? {} : { logger: deps.logger }),
      });
    }
    if (signedIn === null) {
      counter.record();
      return invalidCode();
    }
    return newSessionResponse(
      deps,
      signedIn,
      secret,
      secretHash,
      undefined,
      "sign-in code verify",
      "e-mail",
    );
  });
}

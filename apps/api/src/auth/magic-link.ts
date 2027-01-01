import { PROBLEM_BASE, PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { type Db, createMagicLink, createMagicLinkCapped } from "@levyrail/db";
import type { Context, Hono } from "hono";
import { readBounded } from "../routes/actions.js";
import { type EmailSender, signInMessage } from "./email-sender.js";
import type { HumanCheck } from "./human-check.js";
import { keyedHash, newToken, normalizeEmail, tokenHash } from "./identity.js";
import { newSignInCode, signInCodeHmac, signInMessageWithCode } from "./sign-in-code.js";
import { emailFailureReason } from "./resend-sender.js";
import { mailDayNotes } from "./mail-day-note.js";
import {
  createCounter,
  ipSubject,
  ipSubjectHash,
  positiveInt,
  refusal,
  tooMany,
} from "./rate-limit.js";
import { sqlState } from "../sql-state.js";
import { requestClientIp } from "./request-address.js";
import type { ClientAddressSource } from "./client-address.js";

/**
 * What the verify route needs on top of `AuthDeps` (ADR-005 §2.1–§2.3, §2.5). Absent → the
 * verify route is not registered. The session secret comes from `ApiDeps.session`.
 */
export interface VerifySettings {
  /** `LEVYRAIL_SIGNUPS_PER_IP_DAY` (default 5). */
  readonly signupsPerIpDay: number;
  /** `false` under `LEVYRAIL_SIGNUPS_ENABLED=existing` (default `true`): no new account is created. */
  readonly signupsOpen?: boolean;
  /** `LEVYRAIL_FREE_BUDGET_MICROS` (default 5 000 000), a bigint (hard rule 1). */
  readonly freeBudgetMicros: bigint;
  /** `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` (default 30): verifications per client per hour. */
  readonly verifyIpPerHour?: number;
  /**
   * `LEVYRAIL_SIGNIN_CODE_ENABLED` (ADR-005b, default off): the six-digit code in the sign-in e-mail
   * and its verify route exist together, or neither does. Absent or `false` → no code is sent and
   * `POST /v1/auth/sign-in-code/verify` is not registered.
   */
  readonly signInCode?: boolean;
}

/** What the sign-in routes need (ADR-005 §2.1, §2.5–§2.8; ADR-005a). */
export interface AuthDeps {
  /**
   * The auth pool: connected as a member of `levyrail_auth` only (ADR-005a). Never the tenant
   * pool, which cannot execute the sign-in functions.
   */
  readonly authDb: Db;
  /**
   * The tenant pool, used only to count requests: `rate_limit_hit` is not executable by the auth
   * role (ADR-005a), and it runs outside any transaction.
   */
  readonly limitDb: Db;
  /** `LEVYRAIL_RL_MAGIC_IP_PER_HOUR` (default 10): requests per client per hour. */
  readonly magicLinkIpPerHour?: number;
  /** Budget for the counter write, ms (default 2 000). */
  readonly hitTimeoutMs?: number;
  readonly humanCheck: HumanCheck;
  readonly emailSender: EmailSender;
  /** `LEVYRAIL_IP_HASH_KEY`: server secret for the keyed hashes of IPs. */
  readonly ipHashKey: string;
  /** `LEVYRAIL_APP_ORIGIN`, e.g. `https://app.levyrail.com` (no trailing slash). */
  readonly appOrigin: string;
  /** `LEVYRAIL_TRUSTED_PROXY_HOPS` (default 0: the socket address). */
  readonly trustedProxyHops?: number;
  /** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` (ADR-005 §13): which address the per-address limits count; default the chain. */
  readonly clientAddress?: ClientAddressSource;
  /**
   * `LEVYRAIL_SIGNIN_MAIL_PER_DAY` (ADR-005 §20): sign-in mails of one UTC day, all addresses
   * together. Absent → no ceiling. Over it the answer is the same `202` and nothing is sent.
   */
  readonly signInMailPerDay?: number;
  /** Token lifetime, seconds (default 900). */
  readonly magicLinkTtlSeconds?: number;
  /** Live tokens per address (default 3). */
  readonly magicLinkMaxLive?: number;
  /**
   * `LEVYRAIL_SESSION_SECRET`, from which the key of the sign-in code is derived (ADR-005b §2.1,
   * HKDF label `signin-code-v1`; no new variable). When present, the e-mail carries a six-digit
   * code under the link and the token stores its HMAC; absent → the e-mail is the link alone.
   */
  readonly signInCodeSecret?: string;
  /** Settings of `POST /v1/auth/magic-link/verify`; absent → that route does not exist. */
  readonly verify?: VerifySettings;
  readonly logger?: { error(message: string, error?: unknown): void };
  /** The peer address of the connection; default: the Node socket behind Hono. */
  readonly socketAddress?: (c: Context) => string | undefined;
}

const MAX_BODY = 4 * 1024;
const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };

/**
 * `turnstile_failed` is not in the shared problem table yet (C1's file; requested by issue).
 * Same RFC 9457 shape as `problem()` so nothing changes for a client when it moves there.
 */
const TURNSTILE_FAILED = JSON.stringify({
  type: `${PROBLEM_BASE}turnstile_failed`,
  title: "The human check failed",
  status: 400,
  code: "turnstile_failed",
  retryable: false,
});

const problemJson = (code: "validation_failed" | "service_unavailable", detail: string) => {
  const p = problem(code, { detail });
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, "Cache-Control": "no-store" },
  });
};

const nodeSocketAddress = (c: Context): string | undefined =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;

/**
 * `POST /v1/auth/magic-link` (ADR-005 §2.1). Sign-up and sign-in are one request. After the
 * human check and the shape of the address, **every outcome is the same `202`**: a new address,
 * a known one, an address over its limit, a busy address lock, a failing e-mail provider. The
 * e-mail is sent after the answer has been decided and is not awaited, so the answer's timing
 * does not depend on whether one is sent.
 */
export function registerMagicLinkRequest(app: Hono, deps: AuthDeps): void {
  // A short key makes the stored IP hashes reversible by trying every address.
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const hops = deps.trustedProxyHops ?? 0;
  const ipPerHour = positiveInt("magicLinkIpPerHour", deps.magicLinkIpPerHour ?? 10);
  const HOUR = 3600;
  // One counter for the route: it remembers refusals, so a flooding client costs no database
  // work after the first refusal (the same counter as the /v1 limiter).
  const countRequest = createCounter(deps.limitDb, {
    windowSeconds: HOUR,
    max: ipPerHour,
    budgetMs: positiveInt("hitTimeoutMs", deps.hitTimeoutMs ?? 2_000),
    clock: () => new Date(),
  });
  const mailPerDay =
    deps.signInMailPerDay === undefined
      ? null
      : positiveInt("signInMailPerDay", deps.signInMailPerDay);
  const notes = mailPerDay === null ? null : mailDayNotes(mailPerDay);
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  const sent = () =>
    new Response(JSON.stringify({ status: "sent" }), { status: 202, headers: JSON_HEADERS });

  app.post("/v1/auth/magic-link", async (c) => {
    // A credential makes no sense here; refusing it keeps "one credential per request" simple.
    if (c.req.header("Authorization") !== undefined)
      return problemJson("validation_failed", "this route takes no credential");
    // JSON only: a cross-site form cannot send this type without a CORS preflight.
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return problemJson("validation_failed", "Content-Type must be application/json");
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY)
      return problemJson("validation_failed", "body too large");
    // Bounded read: a chunked body without Content-Length is cut off at the limit.
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return problemJson("validation_failed", "body too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return problemJson("validation_failed", "body is not JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body))
      return problemJson("validation_failed", "body must be an object");
    const keys = Object.keys(body);
    const { email: rawEmail, turnstile_token: humanToken } = body as Record<string, unknown>;
    // Strict: a body naming a tenant, a user or anything else is refused (hard rule 2).
    if (
      keys.some((k) => k !== "email" && k !== "turnstile_token") ||
      typeof humanToken !== "string"
    )
      return problemJson("validation_failed", "expected email and turnstile_token");

    const ip = requestClientIp(c, {
      source: deps.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: deps.logger,
    });
    if (ip === null) {
      // The proxy chain is not what was configured: refuse rather than trust a spoofable value.
      deps.logger?.error("magic link: client address unavailable");
      return problemJson("service_unavailable", "try again later");
    }

    // 1. The per-IP limit, before the human check (ADR-005 §7.8): a flood must not make this
    // server call Cloudflare once per request. Failed checks count too. Fail closed.
    const hit = await countRequest(`magic_ip:${keyedHash(deps.ipHashKey, "ip", ipSubject(ip))}`);
    if (hit === "error" || hit === "late") {
      deps.logger?.error("magic link: rate-limit counter unavailable");
      return problemJson("service_unavailable", "try again later");
    }
    if (!hit.allowed) return tooMany(hit, new Date(), HOUR);

    // 2. The human check: nothing is stored or sent for a script.
    if (!(await deps.humanCheck.verify(humanToken, ip)))
      return new Response(TURNSTILE_FAILED, {
        status: 400,
        headers: { "Content-Type": PROBLEM_CONTENT_TYPE, "Cache-Control": "no-store" },
      });

    // 3. The shape of the address. This is the last answer that depends on the input.
    const email = normalizeEmail(rawEmail);
    if (email === null) return problemJson("validation_failed", "email is not a valid address");

    // 4. Store the token (only its hash), committed before anything is sent.
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("token generation failed");
    // The code (ADR-005b §2.1): drawn and hashed for every request that reaches this point, a
    // throttled one too, so that the work does not depend on the address' state. Never logged.
    const code = deps.signInCodeSecret === undefined ? null : newSignInCode();
    const codeHmac =
      deps.signInCodeSecret === undefined || code === null
        ? undefined
        : signInCodeHmac(deps.signInCodeSecret, email, code);
    let created = false;
    try {
      // create_magic_link refuses any other level; do not depend on the pool's default.
      const made = await deps.authDb.transaction(
        async (tx) => {
          const link = {
            email,
            tokenHash: hash,
            ipHmac: ipSubjectHash(deps.ipHashKey, ip),
            ttlSeconds: deps.magicLinkTtlSeconds ?? 900,
            maxLive: deps.magicLinkMaxLive ?? 3,
            ...(codeHmac === undefined ? {} : { codeHmac }),
          };
          return mailPerDay === null
            ? { created: await createMagicLink(tx, link), mailsToday: null }
            : createMagicLinkCapped(tx, link, mailPerDay);
        },
        { isolationLevel: "read committed" },
      );
      created = made.created;
      for (const line of notes?.(made) ?? []) deps.logger?.error(line);
    } catch (e) {
      // 55P03: the per-address lock was busy. Like a throttled address: answer the same, send nothing.
      if (sqlState(e) !== "55P03") {
        // Never the error itself: its detail can hold the address and the token hash.
        deps.logger?.error(`magic link: database error ${sqlState(e) ?? "unknown"}`);
        return problemJson("service_unavailable", "try again later");
      }
    }

    // 5. Send after the commit, without waiting and without retrying (hard rule 5).
    if (created)
      // Started in a later microtask: a sender that throws synchronously cannot change the answer.
      void Promise.resolve()
        .then(() =>
          deps.emailSender.send(
            code === null
              ? signInMessage(email, deps.appOrigin, token)
              : signInMessageWithCode(email, deps.appOrigin, token, code),
          ),
        )
        .catch((e: unknown) => {
          deps.logger?.error(`magic link: e-mail provider failed: ${emailFailureReason(e)}`);
        });
    return sent();
  });
}

/**
 * `LEVYRAIL_SIGNUPS_ENABLED=false` (docs/lev-005/deploy-spec.md §9): the request is refused with
 * 503 before anything is read. Nothing is stored and no e-mail is sent; sessions that exist keep
 * working.
 */
export function registerSignInDisabled(app: Hono): void {
  app.post("/v1/auth/magic-link", () => refusal("service_unavailable", { "Retry-After": "3600" }));
}

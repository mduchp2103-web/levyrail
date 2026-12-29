// `POST /public/plan-reservations` (ADR-022 §4, docs/api-spec-v1.md §6.6c): "reserve a place" for a
// paid plan. Not a payment: nothing is charged, nothing is promised and no e-mail is sent. No
// credential, no tenant: the row is not tenant data (ADR-022 §2.7). The answer is the same `202 {}`
// for a new and for a known address, and no limit reveals whether an address is already there.
// Order: gate (human check configured) → shape of the body → per-IP limit (before the call to
// Cloudflare, as for the magic link) → human check → daily ceiling → per-address limit →
// `reserve_plan`. The address, the IP and the token never reach a log line, an error or a bucket key
// (the keys are keyed hashes; the IP is not stored anywhere).
import { PROBLEM_BASE, PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { PlanReservationRequest } from "@levyrail/contracts/api";
import { type Db, ReservePlanError, reservePlan } from "@levyrail/db";
import type { Context, Hono } from "hono";
import type { HumanCheck } from "../auth/human-check.js";
import { keyedHash, normalizeEmail } from "../auth/identity.js";
import { createCounter, ipSubject, positiveInt, refusal, tooMany } from "../auth/rate-limit.js";
import { readBounded } from "./actions.js";
import { requestClientIp } from "../auth/request-address.js";
import type { ClientAddressSource } from "../auth/client-address.js";

/** The v1 limits of ADR-022 §4, one constant each. */
export const RESERVATION_IP_PER_HOUR = 5;
export const RESERVATION_EMAIL_PER_DAY = 3;
export const RESERVATION_GLOBAL_PER_DAY = 500;
/** The Turnstile `action` the web widget of the reservation form sets (a token for another action is refused). */
export const RESERVATION_HUMAN_CHECK_ACTION = "plan_reservation";

const MAX_BODY = 4 * 1024;
const HOUR = 3600;
const DAY = 86_400;

export interface PlanReservationDeps {
  /** The tenant pool (`levyrail_app`): it counts the limits and may execute `reserve_plan`. */
  readonly db: Db;
  /** `null`: the human check is not configured and the route answers `503` (ADR-022 §4). */
  readonly humanCheck: HumanCheck | null;
  /** The web origin the answers name (CORS); `null` names none. Never a wildcard. */
  readonly appOrigin: string | null;
  /** `LEVYRAIL_IP_HASH_KEY`, at least 32 bytes. */
  readonly ipHashKey: string;
  readonly trustedProxyHops?: number;
  /** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` (ADR-005 §13): which address the per-address limits count; default the chain. */
  readonly clientAddress?: ClientAddressSource;
  /** Budget for one counted hit, ms (default 2 000). */
  readonly hitTimeoutMs?: number;
  readonly clock?: () => Date;
  readonly socketAddress?: (c: Context) => string | undefined;
  readonly logger?: { error(message: string, error?: unknown): void };
}

const nodeSocketAddress = (c: Context): string | undefined =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;

const TURNSTILE_FAILED = JSON.stringify({
  type: `${PROBLEM_BASE}turnstile_failed`,
  title: "The human check failed",
  status: 400,
  code: "turnstile_failed",
  retryable: false,
});

const problemResponse = (code: "validation_failed" | "service_unavailable", detail: string) => {
  const p = problem(code, { detail });
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE },
  });
};

/** Seconds until the next UTC midnight, at least 1. */
const secondsToMidnight = (now: Date): number =>
  Math.max(
    1,
    Math.ceil(
      (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) /
        1000,
    ),
  );

export function registerPlanReservationRoute(app: Hono, deps: PlanReservationDeps): void {
  // A short key makes the stored IP hashes reversible by trying every address.
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const hops = deps.trustedProxyHops ?? 0;
  const clock = deps.clock ?? (() => new Date());
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  const budgetMs = positiveInt("hitTimeoutMs", deps.hitTimeoutMs ?? 2_000);
  const counter = (windowSeconds: number, max: number) =>
    createCounter(deps.db, { windowSeconds, max, budgetMs, clock });
  const countIp = counter(HOUR, RESERVATION_IP_PER_HOUR);
  const countEmail = counter(DAY, RESERVATION_EMAIL_PER_DAY);
  const countAll = counter(DAY, RESERVATION_GLOBAL_PER_DAY);

  /** Every answer is `no-store` and names the web origin only (spec §6.6c); no wildcard. */
  const answer = (res: Response): Response => {
    res.headers.set("Cache-Control", "no-store");
    if (deps.appOrigin !== null) {
      res.headers.set("Access-Control-Allow-Origin", deps.appOrigin);
      res.headers.append("Vary", "Origin");
    }
    return res;
  };

  // The browser's preflight for a JSON POST: only the web origin, only this method and header.
  app.options("/public/plan-reservations", () => {
    const res = new Response(null, { status: 204 });
    if (deps.appOrigin !== null) {
      res.headers.set("Access-Control-Allow-Methods", "POST");
      res.headers.set("Access-Control-Allow-Headers", "Content-Type");
      res.headers.set("Access-Control-Max-Age", "600");
    }
    return answer(res);
  });

  app.post("/public/plan-reservations", async (c) => {
    const humanCheck = deps.humanCheck;
    if (humanCheck === null)
      return answer(refusal("service_unavailable", { "Retry-After": "300" }));
    // A credential makes no sense here; JSON only (a cross-site form cannot send this type).
    if (c.req.header("Authorization") !== undefined)
      return answer(problemResponse("validation_failed", "this route takes no credential"));
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return answer(problemResponse("validation_failed", "Content-Type must be application/json"));
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY)
      return answer(problemResponse("validation_failed", "body too large"));
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return answer(problemResponse("validation_failed", "body too large"));
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return answer(problemResponse("validation_failed", "body is not JSON"));
    }
    // The contract is strict: an unknown field, a missing consent or an unknown plan is a 400 with a
    // fixed text; the answer never echoes the input (the address among it).
    const parsed = PlanReservationRequest.safeParse(json);
    if (!parsed.success)
      return answer(problemResponse("validation_failed", "the body does not match the request"));
    const body = parsed.data;
    const email = normalizeEmail(body.email);
    if (email === null)
      return answer(problemResponse("validation_failed", "the body does not match the request"));

    const ip = requestClientIp(c, {
      source: deps.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: deps.logger,
    });
    if (ip === null) {
      // The proxy chain is not what was configured: refuse rather than trust a spoofable value.
      deps.logger?.error("plan reservation: client address unavailable");
      return answer(refusal("service_unavailable", { "Retry-After": "30" }));
    }

    // 1. Per IP, before the call to Cloudflare: a flood must not make this server call it once per request.
    const byIp = await countIp(`plan_ip:${keyedHash(deps.ipHashKey, "ip", ipSubject(ip))}`);
    if (byIp === "error" || byIp === "late") {
      deps.logger?.error("plan reservation: rate-limit counter unavailable");
      return answer(refusal("service_unavailable", { "Retry-After": "30" }));
    }
    if (!byIp.allowed) return answer(tooMany(byIp, clock(), HOUR));

    // 2. The human check: nothing is counted further or stored for a script.
    if (!(await humanCheck.verify(body.human_check, ip, RESERVATION_HUMAN_CHECK_ACTION)))
      return answer(
        new Response(TURNSTILE_FAILED, {
          status: 400,
          headers: { "Content-Type": PROBLEM_CONTENT_TYPE },
        }),
      );

    // 3. The daily ceiling, then the per-address limit. Every attempt that passed the human check
    // counts toward the ceiling, a repeat of a known address included (ADR-022 §4), so a limit never
    // answers differently for a new and a known address. The ceiling comes first: an attempt that the
    // per-address limit refuses is still counted, so repeats of one address can reach it.
    const now = clock();
    const day = now.toISOString().slice(0, 10);
    const all = await countAll(
      `plan_global:${keyedHash(deps.ipHashKey, "global", `plan-reservations:${day}`)}`,
    );
    if (all === "error" || all === "late") {
      deps.logger?.error("plan reservation: rate-limit counter unavailable");
      return answer(refusal("service_unavailable", { "Retry-After": "30" }));
    }
    if (!all.allowed)
      return answer(
        refusal("service_unavailable", { "Retry-After": String(secondsToMidnight(now)) }),
      );
    const byEmail = await countEmail(`plan_email:${keyedHash(deps.ipHashKey, "email", email)}`);
    if (byEmail === "error" || byEmail === "late") {
      deps.logger?.error("plan reservation: rate-limit counter unavailable");
      return answer(refusal("service_unavailable", { "Retry-After": "30" }));
    }
    if (!byEmail.allowed) return answer(tooMany(byEmail, clock(), DAY));

    // 4. The write: only reserve_plan writes the table (migration 0120). No branch on whether a row was new.
    try {
      await reservePlan(deps.db, {
        email,
        plan: body.plan,
        clients: body.clients,
        consent: body.consent,
        consentTextVersion: body.consent_text_version,
      });
    } catch (e) {
      if (e instanceof ReservePlanError && e.code === "22023")
        return answer(problemResponse("validation_failed", "the body does not match the request"));
      // The SQLSTATE only: the error's own text could name the address.
      deps.logger?.error(
        `plan reservation: the database refused (${e instanceof ReservePlanError ? (e.code ?? "unknown") : "unknown"})`,
      );
      return answer(refusal("service_unavailable", { "Retry-After": "30" }));
    }
    return answer(c.json({}, 202));
  });
}

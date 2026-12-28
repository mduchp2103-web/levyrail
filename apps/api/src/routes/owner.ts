// The owner's page of totals (ADR-005 §18): `POST /v1/owner/step-up` and `GET /v1/owner/totals`.
// Not in any OpenAPI document, SDK or public list. Everyone who is not the owner with a right code
// gets the router's own 404, byte for byte: the same status, body and headers.
import { createHash } from "node:crypto";
import { type RateLimitHit, rateLimitHit } from "@levyrail/db";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import { tooMany } from "../auth/rate-limit.js";
import { expectedSessionMismatch, csrfOk, readSession } from "../auth/session.js";
import { readCookie, safeEqual } from "../auth/session-cookie.js";
import type { ApiDeps } from "../deps.js";
import {
  COOKIE_LIFE_SECONDS,
  type OwnerConfig,
  issueOwnerCookie,
  matchingStep,
  ownerCookieKey,
  verifyOwnerCookie,
} from "../owner/step-up.js";
import { problemResponse } from "../problems.js";

export const OWNER_COOKIE = "__Secure-levyrail_owner";
const COOKIE_PATH = "/v1/owner";
/** The owner's tries at the code: 5 in 15 minutes, counted for the owner, not for the session. */
const TRIES = 5;
const TRIES_WINDOW_SECONDS = 900;
/** A used step is claimed in two buckets whose windows turn over at different instants. */
const USED_WINDOWS = [86_400, 86_399] as const;

export interface OwnerDeps {
  readonly config: OwnerConfig;
  /** One call of the totals function: its answer as JSON text. Takes nothing from the request. */
  readonly readTotals: () => Promise<string>;
  /** One hit of the rate-limit table; default: the tenant pool's `rate_limit_hit`. Tests. */
  readonly hit?: (bucket: string, windowSeconds: number, max: number) => Promise<RateLimitHit>;
  readonly now?: () => number;
  /** Budget for the counter and for the totals call, ms (default 3 000). */
  readonly budgetMs?: number;
  /** How long one answer of the totals is kept in the process, ms (default 60 000). */
  readonly cacheMs?: number;
  readonly logger?: { info(message: string): void; error(message: string, error?: unknown): void };
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

async function within<T>(ms: number, work: () => Promise<T>): Promise<T | "late" | "error"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      resolve("late");
    }, ms);
  });
  const running = work().catch((): "error" => "error");
  try {
    return await Promise.race([running, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerOwnerRoutes(app: Hono<Env>, deps: ApiDeps, owner: OwnerDeps): void {
  if (deps.session === undefined) return;
  const sessions = { db: deps.db, sessionSecret: deps.session.sessionSecret };
  const key = ownerCookieKey(owner.config.secret);
  const now = owner.now ?? (() => Date.now());
  const budgetMs = owner.budgetMs ?? 3_000;
  const cacheMs = owner.cacheMs ?? 60_000;
  const hit =
    owner.hit ??
    ((bucket: string, windowSeconds: number, max: number) =>
      rateLimitHit(deps.db, bucket, windowSeconds, max));
  let kept: { readonly until: number; readonly body: string } | undefined;

  /** The router's own 404 for this request. */
  const notFound = (c: Context<Env>): Response => problemResponse(c, "not_found");
  const unavailable = (c: Context<Env>): Response =>
    problemResponse(c, "service_unavailable", {}, { "Cache-Control": "no-store" });

  /** The owner's live session, or null: every other state is the same 404 for the caller. */
  const ownerSession = async (c: Context<Env>) => {
    if (c.req.header("Authorization") !== undefined) return null;
    const state = await readSession(sessions, c);
    if (state.kind !== "active") return null;
    if (expectedSessionMismatch(sessions, c, state.sessionId) !== null) return null;
    if (!safeEqual(state.session.userId.toLowerCase(), owner.config.ownerId)) return null;
    return state;
  };

  app.post("/v1/owner/step-up", async (c) => {
    const state = await ownerSession(c);
    if (state === null) return notFound(c);
    if (!csrfOk(sessions, c, state.sessionId)) return notFound(c);
    // The count first, then the code: five tries in 15 minutes for the owner, a right code too.
    const counted = await within(budgetMs, () =>
      hit(`owner_code:${owner.config.ownerId}`, TRIES_WINDOW_SECONDS, TRIES),
    );
    if (counted === "late" || counted === "error") return unavailable(c);
    if (!counted.allowed) return tooMany(counted, new Date(now()), TRIES_WINDOW_SECONDS);
    let code: unknown;
    try {
      const body = await c.req.json<{ code?: unknown } | null>();
      code = body?.code;
    } catch {
      return notFound(c);
    }
    if (typeof code !== "string") return notFound(c);
    const step = matchingStep(owner.config.secret, code, now());
    if (step === null) return notFound(c);
    // The step is claimed in two buckets (windows of 86,400 and 86,399 s): used if either refuses.
    const claims = await within(budgetMs, async () => {
      // Stop at the first refusal: two requests with one code can never both win.
      for (const w of USED_WINDOWS) {
        const r = await hit(
          `owner_used:${sha256(`${owner.config.ownerId}|${String(step)}`)}`,
          w,
          1,
        );
        if (!r.allowed) return false;
      }
      return true;
    });
    if (claims === "late" || claims === "error") return unavailable(c);
    if (!claims) return notFound(c);
    const value = issueOwnerCookie({
      key,
      ownerId: owner.config.ownerId,
      sessionId: state.sessionId,
      nowMs: now(),
    });
    return new Response(null, {
      status: 204,
      headers: {
        "Cache-Control": "no-store",
        "Set-Cookie": `${OWNER_COOKIE}=${value}; Path=${COOKIE_PATH}; Max-Age=${String(COOKIE_LIFE_SECONDS)}; HttpOnly; Secure; SameSite=Strict`,
      },
    });
  });

  app.get("/v1/owner/totals", async (c) => {
    const state = await ownerSession(c);
    if (state === null) return notFound(c);
    const cookie = readCookie(c.req.header("Cookie"), OWNER_COOKIE);
    if (
      cookie === null ||
      !verifyOwnerCookie({
        key,
        ownerId: owner.config.ownerId,
        sessionId: state.sessionId,
        nowMs: now(),
        value: cookie,
      })
    )
      return notFound(c);
    const at = now();
    let body = kept !== undefined && kept.until > at ? kept.body : undefined;
    if (body === undefined) {
      const read = await within(budgetMs, owner.readTotals);
      if (read === "late" || read === "error") {
        owner.logger?.error("owner totals unavailable");
        return unavailable(c);
      }
      body = read;
      kept = { until: at + cacheMs, body };
    }
    owner.logger?.info("owner totals read");
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
}

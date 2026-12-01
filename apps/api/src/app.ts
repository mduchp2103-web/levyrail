import { type Context, Hono } from "hono";
import type { Env } from "./auth.js";
import { ipRateLimit } from "./auth/rate-limit.js";
import { registerE2eOutboxRoute } from "./auth/e2e-outbox.js";
import { registerSessionRoutes } from "./auth/session.js";
import { registerMagicLinkRequest, registerSignInDisabled } from "./auth/magic-link.js";
import type { ApiDeps } from "./deps.js";
import { problemResponse } from "./problems.js";
import { registerReadyRoute } from "./ready.js";
import { registerActionWriteRoutes } from "./routes/actions.js";
import { registerActionReadRoutes } from "./routes/actions-read.js";
import { registerKillSwitchRoutes } from "./routes/kill-switch.js";
import { registerApiKeyRoutes } from "./auth/api-keys.js";

/** The Levyrail HTTP API v1. Every error is `application/problem+json` (RFC 9457). */
export function createApp(deps: ApiDeps): Hono<Env> {
  const app = new Hono<Env>();
  const timeoutMs = deps.timeoutMs ?? 10_000;

  // Time budget per request.
  app.use("*", async (c: Context<Env>, next) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        resolve("late");
      }, timeoutMs);
    });
    const won = await Promise.race([next().then(() => "done" as const), late]);
    clearTimeout(timer);
    if (won === "late")
      c.res = problemResponse(c, "service_unavailable", { detail: "request timed out" });
  });

  // Per-IP limit first: before any credential lookup (ADR-005 §2.5). /health and /ready are
  // outside it (the platform polls them; /ready is single-flight).
  if (deps.rateLimit !== undefined) {
    app.use("/v1/*", ipRateLimit(deps.db, deps.rateLimit, "ip"));
    app.use("/public/*", ipRateLimit(deps.db, deps.rateLimit, "ip_public"));
  }

  app.get("/health", (c) => c.json({ status: "ok" }));
  registerReadyRoute(app, deps);

  // Dashboard session routes exist only when the session secret is wired (ADR-005 §2.3).
  if (deps.session !== undefined)
    registerSessionRoutes(app as unknown as Hono, {
      db: deps.db,
      sessionSecret: deps.session.sessionSecret,
    });
  // Sign-in routes exist only when their dependencies are wired (auth pool, ADR-005a).
  if (deps.auth !== undefined) {
    if ("disabled" in deps.auth) registerSignInDisabled(app as unknown as Hono);
    else registerMagicLinkRequest(app as unknown as Hono, deps.auth);
  }
  if (deps.e2eOutbox !== undefined) registerE2eOutboxRoute(app, deps.e2eOutbox);
  registerActionWriteRoutes(app, deps);
  registerActionReadRoutes(app, deps);
  registerKillSwitchRoutes(app, deps);
  // Self-service API keys are session only (ADR-005 §2.9): they exist with the session routes.
  if (deps.session !== undefined)
    registerApiKeyRoutes(app as unknown as Hono, {
      db: deps.db,
      sessionSecret: deps.session.sessionSecret,
      ...(deps.apiKey === undefined ? {} : { apiKey: deps.apiKey }),
      ...(deps.maxLiveKeys === undefined ? {} : { maxLiveKeys: deps.maxLiveKeys }),
    });

  app.notFound((c) => problemResponse(c, "not_found"));
  app.onError((e, c) => {
    deps.logger?.error("unhandled error", e);
    return problemResponse(c, "internal");
  });
  return app;
}

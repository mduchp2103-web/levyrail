import { type Context, Hono } from "hono";
import type { Env } from "./auth.js";
import { ipRateLimit } from "./auth/rate-limit.js";
import type { ApiDeps } from "./deps.js";
import { problemResponse } from "./problems.js";
import { registerReadyRoute } from "./ready.js";
import { registerActionWriteRoutes } from "./routes/actions.js";
import { registerActionReadRoutes } from "./routes/actions-read.js";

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
    const limit = ipRateLimit(deps.db, deps.rateLimit, deps.now ?? (() => new Date()));
    app.use("/v1/*", limit);
    app.use("/public/*", limit);
  }

  app.get("/health", (c) => c.json({ status: "ok" }));
  registerReadyRoute(app, deps);

  registerActionWriteRoutes(app, deps);
  registerActionReadRoutes(app, deps);

  app.notFound((c) => problemResponse(c, "not_found"));
  app.onError((e, c) => {
    deps.logger?.error("unhandled error", e);
    return problemResponse(c, "internal");
  });
  return app;
}

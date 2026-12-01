import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { problemResponse } from "../problems.js";
import type { OutboxEmailSender } from "./email-sender.js";
import { safeEqual } from "./session-cookie.js";

export interface E2eOutboxDeps {
  /** The one sender of this process (the same instance the sign-in route sends through). */
  readonly outbox: OutboxEmailSender;
  /** `LEVYRAIL_E2E_SECRET`, already checked by `loadAuthConfig` (32 bytes, not another secret). */
  readonly secret: string;
}

const BEARER = /^Bearer (.+)$/s;

/**
 * `GET /internal/e2e/outbox?to=<address>` (ADR-005 §8 item 1): the newest message the `outbox`
 * sender kept for that address, for the end-to-end test. It exists only when the outbox does
 * (`outbox` provider, development or staging: `loadAuthConfig` decides). Not part of API v1 and
 * not in the OpenAPI document.
 *
 * A missing or wrong secret, an unknown address and a missing address are all the answer of an
 * unknown path (`404 not_found`): the route does not say that it exists. The secret is compared
 * in constant time and is read from `Authorization: Bearer` only, never from the address, which
 * proxies log. The address must be URL-encoded (`+` in `?to=` reads as a space; send `%2B`).
 * Reading consumes neither the message nor its token.
 */
export function registerE2eOutboxRoute(app: Hono<Env>, deps: E2eOutboxDeps): void {
  app.get("/internal/e2e/outbox", (c) => {
    const given = BEARER.exec(c.req.header("Authorization") ?? "")?.[1] ?? "";
    // Evaluated even when the header is absent, so every request does the same work.
    const secretOk = safeEqual(given, deps.secret);
    const queries = c.req.queries("to") ?? [];
    const message = queries.length === 1 ? deps.outbox.newestFor(queries[0] ?? "") : undefined;
    if (!secretOk || message === undefined) return problemResponse(c, "not_found");
    return c.json(
      {
        to: message.to,
        subject: message.subject,
        text: message.text,
        created_at: message.createdAt.toISOString(),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });
}

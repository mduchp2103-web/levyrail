// The request to the client (ADR-034 §3.2, "The request"; docs/api-spec-v1.md §6.6j): an agency person
// asks the client org's checked address to confirm one receipt, `POST /v1/actions/{id}/confirmation-requests`
// and `POST /v1/verifications/{id}/confirmation-requests`. Session only, with the CSRF header, at
// least `approver` in the receipt's client org, and the agency (`not_agency_member` otherwise).
//
// The route sends no mail and makes no token: the request row, its event and the mail's outbox row
// commit in one transaction (`request_client_confirmation`, rule 3), and the worker makes the link
// when it sends it (rule 5). The client is never named: it is the receipt's own org, so the org is the
// session's and nothing in the request can change it (rules 2 and 16). The answer holds no address.
//
// Order (ADR-034 §3.2, spec §6.3b): the credential, the lock, the session tag and CSRF (`signedInPerson`),
// the per-session limit, the role, the body, the generic `404` of a malformed id, then the database function, which decides the
// membership before it reads the receipt, so a refusal of the person never tells whether the receipt exists.
import { ConfirmationLinkRequestV1, CreateConfirmationLinkRequest } from "@levyrail/contracts/api";
import {
  type ConfirmationReceiptKind,
  ConfirmationDbError,
  requestClientConfirmation,
  withOrg,
} from "@levyrail/db";
import type { Context, Hono } from "hono";
import { type Env, credentialLimit } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";
import { signedInPerson } from "./person-session.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The database counts 20 requests per org per hour and says only "refused", not when the window
 * ends. An hour is the window, so this can be early, never late.
 */
export const REQUEST_RETRY_AFTER_SECONDS = 3600;

/** A lock or statement timeout, or a serialisation failure: nothing was written, try again. */
const BUSY = new Set(["55P03", "57014", "40001", "40P01"]);

export function registerConfirmationRequestRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const route = (kind: ConfirmationReceiptKind, path: string) => {
    app.post(path, async (c: Context<Env>) => {
      const state = await signedInPerson(c, deps, { csrf: true });
      if (state instanceof Response) return state;
      // The per-session limit comes before the role (spec §6.3b: limits, scope, role, body).
      const limited = await credentialLimit(deps, `session:${state.sessionId}`);
      if (limited !== null) return limited;
      // ADR-017 §2.2: asking the client needs `approver`, read before the body and the receipt.
      const refused = requireRole(c, state.session.role, "approver");
      if (refused !== null) return refused;
      const { orgId, userId } = state.session;

      // An empty body is `{}`; anything in it is `400`: the client is the receipt's own org.
      const body = await parseBody(c, CreateConfirmationLinkRequest, {});
      if (body instanceof Response) return body;
      const id = c.req.param("id");
      if (id === undefined || !UUID.test(id)) return notFound();

      let result: Awaited<ReturnType<typeof requestClientConfirmation>>;
      try {
        // Committed on a refusal too: a refused request may have closed one that no longer works.
        result = await withOrg(deps.db, orgId, (tx) =>
          requestClientConfirmation(tx, { userId, kind, receiptId: id }),
        );
      } catch (e) {
        if (e instanceof ConfirmationDbError && e.code !== undefined && BUSY.has(e.code))
          return problemResponse(c, "service_unavailable", {}, { "Retry-After": "1" });
        throw e;
      }

      switch (result.outcome) {
        case "requested": {
          const out = ConfirmationLinkRequestV1.safeParse({
            id: result.requestId,
            receipt_kind: kind,
            receipt_id: id,
            status: "open",
            created_at: result.createdAt.toISOString(),
            expires_at: result.expiresAt.toISOString(),
          });
          // The answer must match its contract: a mismatch is an error, never a wrong body.
          if (!out.success) throw new Error("the confirmation request does not match its contract");
          return c.json(out.data, 201, { "Cache-Control": "no-store" });
        }
        case "insufficient_role":
          // The role changed after the session was read: the same answer as the route's own.
          return problemResponse(c, "insufficient_role", { required_role: "approver" });
        case "not_found":
          return notFound();
        case "rate_limited":
          return problemResponse(
            c,
            "rate_limited",
            {},
            { "Retry-After": String(REQUEST_RETRY_AFTER_SECONDS) },
          );
        case "not_agency_member":
        case "not_confirmable":
        case "confirmation_email_unchecked":
        case "confirmation_request_open":
          return problemResponse(c, result.outcome);
      }
    });
  };
  route("action", "/v1/actions/:id/confirmation-requests");
  route("verification", "/v1/verifications/:id/confirmation-requests");
}

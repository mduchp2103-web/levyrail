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
// the per-session limit, the role, the person (the database decides the membership before it reads any
// receipt, so it is asked about an id no receipt has), the body, the generic `404` of a malformed id, then
// the function again with the real id. A refusal of the person never tells whether the receipt exists.
import { ConfirmationLinkRequestV1, CreateConfirmationLinkRequest } from "@levyrail/contracts/api";
import {
  type ConfirmationReceiptKind,
  ConfirmationDbError,
  requestClientConfirmation,
  withOrg,
} from "@levyrail/db";
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { type Env, credentialLimit } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";
import { type ActiveSession, signedInPerson } from "./person-session.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The database counts 20 requests per org in a sliding hour and says only "refused", not when the
 * oldest one leaves it. That is always within the hour, so a full hour can be late, never early.
 */
export const REQUEST_RETRY_AFTER_SECONDS = 3600;

/** A lock or statement timeout, or a serialisation failure: nothing was written, try again. */
const BUSY = new Set(["55P03", "57014", "40001", "40P01"]);

type Asked = Awaited<ReturnType<typeof requestClientConfirmation>>;

/** One call of the database function in its own transaction (committed on a refusal too, as it says). */
async function ask(
  c: Context<Env>,
  deps: ApiDeps,
  orgId: string,
  userId: string,
  kind: ConfirmationReceiptKind,
  receiptId: string,
): Promise<Asked | Response> {
  try {
    // Committed on a refusal too: a refused request may have closed one that no longer works.
    return await withOrg(deps.db, orgId, (tx) =>
      requestClientConfirmation(tx, { userId, kind, receiptId }),
    );
  } catch (e) {
    if (e instanceof ConfirmationDbError && e.code !== undefined && BUSY.has(e.code))
      return problemResponse(c, "service_unavailable", {}, { "Retry-After": "1" });
    throw e;
  }
}

/** The answer of every outcome but `requested`; `not_found` is the generic 404 of every other id. */
function refuse(c: Context<Env>, why: Exclude<Asked["outcome"], "requested">): Response {
  switch (why) {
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
    default:
      return problemResponse(c, why);
  }
}

/** What the two routes share, once the session is known (the guard is in each route's own body). */
async function request(
  c: Context<Env>,
  deps: ApiDeps,
  state: ActiveSession,
  kind: ConfirmationReceiptKind,
): Promise<Response> {
  // The per-session limit comes before the role (spec §6.3b: limits, scope, role, body).
  const limited = await credentialLimit(deps, `session:${state.sessionId}`);
  if (limited !== null) return limited;
  // ADR-017 §2.2: asking the client needs `approver`, read before the body and the receipt.
  const refused = requireRole(c, state.session.role, "approver");
  if (refused !== null) return refused;
  const { orgId, userId } = state.session;

  // Who is not of the agency is told so before the body and the id are read (ADR-034 §3.2). The
  // function decides the person before it looks for a receipt, so it is asked about an id that no
  // receipt has (the same question C16's list route asks): `not_found` is "the person may go on".
  const person = await ask(c, deps, orgId, userId, kind, randomUUID());
  if (person instanceof Response) return person;
  if (person.outcome === "requested") throw new Error("a request for a receipt that no org has");
  if (person.outcome !== "not_found") return refuse(c, person.outcome);

  // An empty body is `{}`; anything in it is `400`: the client is the receipt's own org.
  const body = await parseBody(c, CreateConfirmationLinkRequest, {});
  if (body instanceof Response) return body;
  const id = c.req.param("id");
  if (id === undefined || !UUID.test(id)) return notFound();

  // The role and the membership are read again here, in the transaction that writes.
  const result = await ask(c, deps, orgId, userId, kind, id);
  if (result instanceof Response) return result;

  if (result.outcome !== "requested") return refuse(c, result.outcome);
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

export function registerConfirmationRequestRoutes(app: Hono<Env>, deps: ApiDeps): void {
  // Literal paths and the guard in each route's own body: `apps/web/test/csrf-read-drift.test.ts`
  // reads the source and cannot follow a loop over a variable.
  app.post("/v1/actions/:id/confirmation-requests", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    return request(c, deps, state, "action");
  });
  app.post("/v1/verifications/:id/confirmation-requests", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    return request(c, deps, state, "verification");
  });
}

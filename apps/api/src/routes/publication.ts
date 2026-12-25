// `POST /v1/actions/{id}/publication` (docs/api-spec-v1.md §6.6; ADR-005 §2.11): a signed-in person
// makes the public receipt of an action of their own org public, or withdraws it. Session only, and
// the CSRF header is needed. The org and the user come from the session, never from the request
// (hard rule 2). The database decides what may be public (migration 0097: SUCCEEDED, verified,
// not a sandbox action, every cited check passed); this file only maps its refusals. The public id
// is the credential of the public page: no log line or error of this file holds it.
import { PublicationRequest, PublicationResponse } from "@levyrail/contracts/api";
import { ReceiptPublicationError, setReceiptPublication, withOrg } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, notFound, readBounded } from "./actions.js";
import { signedInGate } from "./signed-in.js";

const MAX_BODY = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function registerPublicationRoute(app: Hono<Env>, deps: ApiDeps): void {
  const signedIn = signedInGate(deps);

  app.post("/v1/actions/:id/publication", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: publishing or withdrawing a page needs `admin`, read before the body (spec §6.3b).
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    // Another org's action, an unknown one and a malformed id are the same generic 404.
    const actionId = c.req.param("id");
    if (!UUID.test(actionId)) return notFound();
    const { orgId, userId } = state.session;

    const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return tooLarge();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(PublicationRequest, json);
    if (input instanceof Response) return input;

    try {
      const out = await withOrg(deps.db, orgId, (tx) =>
        setReceiptPublication(tx, { actionId, userId, public: input.public }),
      );
      const body = PublicationResponse.safeParse({
        action_id: actionId,
        public: out.public,
        public_id: out.publicId,
        occurred_at: out.occurredAt.toISOString(),
      });
      // The answer must match its contract: a mismatch is an error, never a wrong body.
      if (!body.success) throw new Error("a publication answer does not match its contract");
      // The answer holds the public id: nothing may keep a copy of it.
      c.header("Cache-Control", "no-store");
      return c.json(body.data, 200);
    } catch (e) {
      if (e instanceof ReceiptPublicationError) {
        if (e.code === "action_not_found") return notFound();
        if (e.code === "sandbox_receipt_not_public")
          return problemResponse(c, "sandbox_receipt_not_public");
        if (e.code === "not_publishable") return problemResponse(c, "not_publishable");
      }
      throw e;
    }
  });
}

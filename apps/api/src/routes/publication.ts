// `POST /v1/actions/{id}/publication` (docs/api-spec-v1.md §6.6; ADR-005 §2.11): a signed-in person
// makes the public receipt of an action of their own org public, or withdraws it. Session only, and
// the CSRF header is needed. The org and the user come from the session, never from the request
// (hard rule 2). The database decides what may be public (migration 0097: SUCCEEDED, verified,
// not a sandbox action, every cited check passed); this file maps its refusals and adds one:
// a receipt the public page cannot show yet is `409 not_publishable` too (finding C4-F6). The public id
// is the credential of the public page: no log line or error of this file holds it.
import { PublicationRequest, PublicationResponse } from "@levyrail/contracts/api";
import {
  ReceiptPublicationError,
  actionEvents,
  actions,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { CMS_TYPE, isProjectedCheck } from "../public-receipt.js";
import { checkBody, notFound, readBounded } from "./actions.js";
import { databaseBusy } from "./database-busy.js";
import { signedInGate } from "./signed-in.js";

const MAX_BODY = 1024;
/** The public page would be a 404 for this receipt: nothing is published (the transaction rolls back). */
class NoPublicProjection extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether the public page can show every check the action's verification rests on. The database
 * decides what may be public (`receipt_publishable`); the page shows less: a receipt verified by a
 * connector read is accepted by the first and refused by the second until ADR-037's projection
 * lands, and a link to a 404 page is a promise the page does not keep (finding C4-F6). Read as the
 * receipt reads it: the rows cited by the latest verification event.
 */
async function pageCanShow(
  tx: Parameters<Parameters<typeof withOrg>[2]>[0],
  orgId: string,
  actionId: string,
) {
  const [action] = await tx
    .select({ type: actions.type })
    .from(actions)
    .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
  if (action === undefined) return false;
  const events = await tx
    .select({ axis: actionEvents.axis, data: actionEvents.data })
    .from(actionEvents)
    .where(and(eq(actionEvents.orgId, orgId), eq(actionEvents.actionId, actionId)))
    .orderBy(asc(actionEvents.seq));
  const cited = (
    events.filter((e) => e.axis === "verification").at(-1)?.data as
      { results?: unknown } | undefined
  )?.results;
  const ids = Array.isArray(cited) ? cited.filter((x): x is string => typeof x === "string") : [];
  if (ids.length === 0) return false;
  const checks = await tx
    .select({ check: verificationResults.check })
    .from(verificationResults)
    .where(
      and(
        eq(verificationResults.orgId, orgId),
        eq(verificationResults.actionId, actionId),
        inArray(verificationResults.id, ids),
      ),
    );
  return (
    checks.length > 0 && checks.every((c) => isProjectedCheck(c.check, action.type === CMS_TYPE))
  );
}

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
      const out = await withOrg(deps.db, orgId, async (tx) => {
        const set = await setReceiptPublication(tx, { actionId, userId, public: input.public });
        if (input.public && !(await pageCanShow(tx, orgId, actionId)))
          throw new NoPublicProjection();
        return set;
      });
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
      if (e instanceof NoPublicProjection) return problemResponse(c, "not_publishable");
      if (e instanceof ReceiptPublicationError) {
        if (e.code === "action_not_found") return notFound();
        if (e.code === "sandbox_receipt_not_public")
          return problemResponse(c, "sandbox_receipt_not_public");
        if (e.code === "not_publishable") return problemResponse(c, "not_publishable");
      }
      // The function takes the action's row `FOR UPDATE` (0097): nothing was written.
      if (databaseBusy(e))
        return problemResponse(c, "service_unavailable", {}, { "Retry-After": "1" });
      throw e;
    }
  });
}

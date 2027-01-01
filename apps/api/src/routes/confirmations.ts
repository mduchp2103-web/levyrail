// The confirmations of a receipt (ADR-034 §3; docs/api-spec-v1.md §6.6j), list and agency:
//   GET and POST /v1/{actions|verifications}/{id}/confirmations
// A confirmation is a person's statement that Levyrail records and signs. It verifies nothing (hard
// rules 6 and 10). The list has the receipt's own visibility. The agency confirms in a session, with the
// CSRF header; org and user come from the session, never from the request (hard rule 2), and the database
// decides who is of the agency and what may be confirmed (migration 0169). The worker signs later.
import { randomUUID } from "node:crypto";
import {
  type ConfirmationList as ConfirmationListV1,
  ConfirmationList,
  ConfirmationV1,
  CreateConfirmationRequest,
} from "@levyrail/contracts/api";
import {
  type AgencyConfirmationRefusal,
  ConfirmationDbError,
  type ConfirmationReceiptKind,
  type Db,
  type VerifiedApiKey,
  anchorEntries,
  confirmReceiptAsAgency,
  confirmSeenReceiptAsAgency,
  findOwnedAction,
  listConfirmations,
  verificationOf,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import type { Context, Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, notFound, readBounded } from "./actions.js";
import { agentPrincipal } from "./agent-principal.js";
import { signedInGate } from "./signed-in.js";

const MAX_BODY = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A lock or statement timeout, or a serialisation failure: nothing was written, try again. */
const BUSY = new Set(["55P03", "57014", "40001", "40P01"]);
const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Whether the credential may read the receipt (spec §1.4): an agent key its own agent's, a person the org's. */
async function mayRead(
  tx: Db,
  key: VerifiedApiKey,
  kind: ConfirmationReceiptKind,
  id: string,
): Promise<boolean> {
  if (key.agentId === undefined && key.userId === undefined) return false;
  if (kind === "verification")
    // A sandbox key never reads a real verification (ADR-014 §2.3), as `GET /v1/verifications/{id}`.
    return (
      key.sandbox !== true &&
      (await verificationOf(tx, id, { agentId: key.agentId ?? null })) !== null
    );
  const principal =
    key.agentId !== undefined
      ? agentPrincipal(key, key.agentId)
      : { orgId: key.orgId, userId: key.userId as string };
  return (await findOwnedAction(tx, principal, id)) !== undefined;
}

/** The list of one receipt; `tx` is a snapshot, so a state never disagrees with its rows. */
async function listOf(
  tx: Db,
  kind: ConfirmationReceiptKind,
  receiptId: string,
): Promise<ConfirmationListV1> {
  const rows = await listConfirmations(tx, { kind, receiptId });
  const anchors =
    rows.length === 0
      ? []
      : (
          await anchorEntries(
            tx,
            kind === "action" ? { kind, receiptId } : { kind, receiptId, servedKid: null },
          )
        ).confirmations;
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  return ConfirmationList.parse({
    data: rows.map((r) => ({
      id: r.id,
      receipt_kind: kind,
      receipt_id: receiptId,
      receipt_version: r.receiptVersion,
      as: r.as,
      channel: r.as === "agency" ? "session" : "email_link",
      withdraws: r.withdraws,
      confirmed_at: r.confirmedAt.toISOString(),
      signature_status: r.signatures.length > 0 ? "signed" : "pending",
      signatures: r.signatures.map((s) => ({
        kid: s.kid,
        jws: s.jws,
        signed_at: s.signedAt.toISOString(),
      })),
      anchors: anchors.filter((a) => a.confirmation_id === r.id),
      address_changed_since_confirmation: r.addressChangedSinceConfirmation,
    })),
    state: rows.flatMap((r) =>
      r.state === null ? [] : [{ confirmation_id: r.id, as: r.as, status: r.state }],
    ),
  });
}

/** `rate_limited` (the limits of 0195, over 24 hours): late, but never early. */
const CONFIRM_RETRY_AFTER_SECONDS = 86_400;

/** The answer of a refusal of the database; `not_found` is the generic 404 of every other id. */
function refusal(c: Context<Env>, why: AgencyConfirmationRefusal): Response {
  if (why === "not_found") return notFound();
  if (why === "rate_limited")
    return problemResponse(c, why, {}, { "Retry-After": String(CONFIRM_RETRY_AFTER_SECONDS) });
  return problemResponse(c, why, why === "insufficient_role" ? { required_role: "approver" } : {});
}

/** What `run` gives, or `503` when the database is busy; any other failure is thrown on. */
async function orBusy<T>(c: Context<Env>, run: () => Promise<T>): Promise<T | Response> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ConfirmationDbError && e.code !== undefined && BUSY.has(e.code))
      return problemResponse(c, "service_unavailable", {}, { "Retry-After": "1" });
    throw e;
  }
}

/** `GET …/confirmations` of one kind, for a credential whose scope is checked. */
async function answerList(
  c: Context<Env>,
  deps: ApiDeps,
  kind: ConfirmationReceiptKind,
  id: string,
): Promise<Response> {
  const key = c.get("auth");
  if (!UUID.test(id)) return notFound();
  const list = await withOrgSnapshot(deps.db, key.orgId, async (tx) =>
    (await mayRead(tx, key, kind, id)) ? listOf(tx, kind, id) : null,
  );
  return list === null ? notFound() : c.json(list, 200, NO_STORE);
}

/** `POST …/confirmations` of one kind, for a signed-in person whose CSRF token is checked. */
async function answerConfirm(
  c: Context<Env>,
  deps: ApiDeps,
  session: { readonly orgId: string; readonly userId: string; readonly role: string },
  kind: ConfirmationReceiptKind,
  receiptId: string,
): Promise<Response> {
  const refused = requireRole(c, session.role, "approver");
  if (refused !== null) return refused;
  const { orgId, userId } = session;
  // Who is not of the agency is told so before the id and the body are read (ADR-034 §3.2). The
  // database answers that before it looks for a receipt, so it is asked about an id that no receipt has.
  const person = await orBusy(c, () =>
    withOrg(deps.db, orgId, async (tx) => {
      const none = { userId, kind, receiptId: randomUUID(), withdraws: null };
      const { outcome } = await confirmReceiptAsAgency(tx, none);
      if (outcome === "recorded") throw new Error("a confirmation of an unknown receipt");
      return outcome;
    }),
  );
  if (person instanceof Response) return person;
  if (person !== "not_found") return refusal(c, person);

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
  const input = checkBody(CreateConfirmationRequest, json);
  if (input instanceof Response) return input;
  const withdraws = "withdraws" in input ? input.withdraws.toLowerCase() : null;

  // Another org's receipt, an unknown one and a malformed id are the same generic 404.
  if (!UUID.test(receiptId)) return notFound();
  // The role and the agency membership are read again here, in the transaction that writes.
  // It compares the version the person saw with the one it stores, so the route reads no version.
  const seen = "withdraws" in input ? undefined : input.receipt_version;
  const said = await orBusy(c, () =>
    withOrg(deps.db, orgId, (tx) =>
      seen === undefined
        ? confirmReceiptAsAgency(tx, { userId, kind, receiptId, withdraws })
        : confirmSeenReceiptAsAgency(tx, { userId, kind, receiptId, receiptVersion: seen }),
    ),
  );
  if (said instanceof Response) return said;
  if (said.outcome === "receipt_version_changed")
    return problemResponse(c, said.outcome, {
      current_receipt_version: said.currentReceiptVersion,
    });
  if (said.outcome !== "recorded") return refusal(c, said.outcome);
  const body = ConfirmationV1.parse({
    id: said.confirmationId,
    receipt_kind: kind,
    receipt_id: receiptId,
    receipt_version: said.receiptVersion,
    as: "agency",
    channel: "session",
    withdraws,
    confirmed_at: said.confirmedAt.toISOString(),
    signature_status: "pending",
  });
  return c.json(body, 201, NO_STORE);
}

export function registerConfirmationRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const signedIn = signedInGate(deps);
  const read = requireScope(deps, "receipts:read");

  app.get("/v1/actions/:id/confirmations", read, (c) =>
    answerList(c, deps, "action", c.req.param("id")),
  );
  app.get("/v1/verifications/:id/confirmations", read, (c) =>
    answerList(c, deps, "verification", c.req.param("id")),
  );
  app.post("/v1/actions/:id/confirmations", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    return answerConfirm(c, deps, state.session, "action", c.req.param("id"));
  });
  app.post("/v1/verifications/:id/confirmations", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    return answerConfirm(c, deps, state.session, "verification", c.req.param("id"));
  });
}

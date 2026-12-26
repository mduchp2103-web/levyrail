// `POST /v1/verifications/{id}/publication` (ADR-032 §3.6a; api-spec §6.6k): a
// signed-in person makes a verification of their own org public, or withdraws it. Session only, and
// the CSRF header is needed. The org and the user come from the session, never from the request
// (hard rule 2). The database decides what may be public (C1's `verification_publishable`: done
// and VERIFIED, not a re-check, signed under a key that is not revoked, the org's content not
// erased); this file maps its refusals.
// The public id is the credential of the public page: no log line or error of this file holds it.
import {
  VerificationPublicationRequest,
  VerificationPublicationResponse,
} from "@levyrail/contracts/api";
import { VerificationPublicationError, setVerificationPublication, withOrg } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { sqlState } from "../sql-state.js";
import { checkBody, notFound, readBounded } from "./actions.js";
import { signedInGate } from "./signed-in.js";

const MAX_BODY = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * A lock or statement timeout, a deadlock or a serialisation failure: the function takes the verification's
 * row `FOR UPDATE` (0185), so another transaction on it can hold this call. Nothing was written:
 * the retryable `503`, as the confirmation routes answer (audit A14-2).
 */
const BUSY = new Set(["55P03", "57014", "40001", "40P01"]);

export function registerVerificationPublicationRoute(app: Hono<Env>, deps: ApiDeps): void {
  const signedIn = signedInGate(deps);

  app.post("/v1/verifications/:id/publication", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: publishing or withdrawing a page needs `admin`, read before the body (spec §6.3b).
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    // Another org's verification, an unknown one and a malformed id are the same generic 404.
    const verificationId = c.req.param("id");
    if (!UUID.test(verificationId)) return notFound();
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
    const input = checkBody(VerificationPublicationRequest, json);
    if (input instanceof Response) return input;

    try {
      const out = await withOrg(deps.db, orgId, (tx) =>
        setVerificationPublication(tx, { verificationId, userId, public: input.public }),
      );
      const body = VerificationPublicationResponse.safeParse({
        verification_id: verificationId,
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
      if (e instanceof VerificationPublicationError) {
        if (e.code === "verification_not_found") return notFound();
        if (e.code === "not_publishable") return problemResponse(c, "not_publishable");
      }
      const code = sqlState(e);
      if (code !== undefined && BUSY.has(code))
        return problemResponse(c, "service_unavailable", {}, { "Retry-After": "1" });
      throw e;
    }
  });
}

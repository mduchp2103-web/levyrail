// The evidence pack routes (ADR-034 §4.1, docs/api-spec-v1.md §6.6i):
//   GET /v1/actions/{id}/evidence-pack, GET /v1/verifications/{id}/evidence-pack,
//   GET /public/receipts/{public_id}/evidence-pack.
// The API assembles the ZIP from stored rows and stored signatures only: it signs nothing and calls no
// provider (hard rule 5). A list that is stale or missing is served unsigned and the worker is asked
// for a new signature. The tenant is the credential's, or, on the public route, the database's own
// lookup of the public id (never the request). The audience of the list is decided here and nowhere
// else: a session of `approver` or above reads `private` (with `snapshot/`), every other private
// caller `private_withheld`, the public route `public`.
import { PackTooLargeError, type StoredPack, servePack } from "@levyrail/evidence-pack";
import {
  type EvidencePackKind,
  type VerifiedApiKey,
  findOwnedAction,
  findPublicReceiptAction,
  latestEvidencePack,
  requestEvidencePack,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { readActionPack, readVerificationPack } from "@levyrail/pack-reader";
import type { Context, Hono } from "hono";
import { type Env, requireScope, requireScopeFor } from "../auth.js";
import { credentialRole } from "../auth/credential-role.js";
import { roleAtLeast } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse, sendProblem } from "../problems.js";
import { problem } from "@levyrail/contracts";
import { notFound } from "./actions.js";
import { agentPrincipal } from "./agent-principal.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NO_STORE = { "Cache-Control": "no-store" } as const;
const NO_SNIFF = { "X-Content-Type-Options": "nosniff" } as const;

/** The pack as a download: `application/zip`, an attachment, never stored. */
const zipResponse = (zip: Uint8Array, name: string): Response =>
  new Response(new Uint8Array(zip), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name}"`,
      ...NO_STORE,
      ...NO_SNIFF,
    },
  });

/** The 413 of a pack over a limit of its list (ADR-034 §4.1): never built in part. */
const tooLarge = (c: Context): Response => problemResponse(c, "pack_too_large");

/** The stored list in the shape `servePack` takes. */
const asStored = (s: Awaited<ReturnType<typeof latestEvidencePack>>): StoredPack | null =>
  s === null
    ? null
    : { manifest: s.manifest, jws: s.jws, summaryPdf: s.summaryPdf, pending: s.pending };

/**
 * The audience of a private pack (ADR-034 §4.1): `snapshot/` files are customer content and need a
 * **session** of `approver` or above; an API key of any kind, and a lower role, get the list with
 * those files withheld. A key has a `keyId`; a session's is null (auth.ts).
 */
const privateAudience = async (
  deps: ApiDeps,
  key: VerifiedApiKey,
): Promise<"private" | "private_withheld"> =>
  key.keyId === null && roleAtLeast(await credentialRole(deps, key), "approver")
    ? "private"
    : "private_withheld";

/** Asks the worker for a new signature after the snapshot closed; a failure is logged and never the answer's. */
const requestSigning = async (
  deps: ApiDeps,
  orgId: string,
  kind: EvidencePackKind,
  receiptId: string,
  label: string,
): Promise<void> => {
  try {
    await withOrg(deps.db, orgId, (tx) => requestEvidencePack(tx, kind, receiptId));
  } catch {
    // The driver's error may carry the id: only a fixed line is logged.
    deps.logger?.error(`${label}: the signing request failed`);
  }
};

export function registerEvidencePackRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const currency = deps.costCurrency ?? "USD";
  const settings = () =>
    deps.receiptIssuer === undefined ? null : { issuer: deps.receiptIssuer, currency };

  // An action's pack: the receipt's own visibility (§1.4): an agent key its own agent's, a person
  // the org's; anything else is the generic 404.
  app.get("/v1/actions/:id/evidence-pack", requireScope(deps, "receipts:read"), async (c) => {
    const key = c.get("auth");
    const id = c.req.param("id");
    const principal =
      key.agentId !== undefined
        ? agentPrincipal(key, key.agentId)
        : key.userId !== undefined
          ? { orgId: key.orgId, userId: key.userId }
          : null;
    if (principal === null || !UUID.test(id)) return notFound();
    const s = settings();
    if (s === null) {
      deps.logger?.error("evidence pack: LEVYRAIL_RECEIPT_ISSUER is not configured");
      return sendProblem(problem("service_unavailable"), { ...NO_STORE, "Retry-After": "60" });
    }
    const audience = await privateAudience(deps, key);
    const of = { kind: "action", receiptId: id, audience } as const;
    try {
      const served = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
        if ((await findOwnedAction(tx, principal, id)) === undefined) return null;
        const stored = await latestEvidencePack(tx, of);
        const content = await readActionPack(tx, key.orgId, of, s, stored?.kid ?? null);
        return content === null ? null : servePack(of, content, asStored(stored));
      });
      if (served === null) return notFound();
      if (!served.current) await requestSigning(deps, key.orgId, "action", id, "evidence pack");
      return zipResponse(served.zip, `levyrail-evidence-${id}.zip`);
    } catch (e) {
      if (e instanceof PackTooLargeError) return tooLarge(c);
      throw e;
    }
  });

  // A verification's pack: the reader is the credential's agent, or a person of the org (ADR-032 §3.2).
  app.get(
    "/v1/verifications/:id/evidence-pack",
    requireScopeFor(deps, (k) =>
      k.agentId !== undefined || k.userId !== undefined ? "receipts:read" : null,
    ),
    async (c) => {
      const key = c.get("auth");
      const id = c.req.param("id");
      // A sandbox key never reads a real verification (ADR-014 §2.3), as `GET /v1/verifications/{id}`.
      if (!UUID.test(id) || key.sandbox === true) return problemResponse(c, "not_found");
      const s = settings();
      if (s === null) {
        deps.logger?.error("evidence pack: LEVYRAIL_RECEIPT_ISSUER is not configured");
        return sendProblem(problem("service_unavailable"), { ...NO_STORE, "Retry-After": "60" });
      }
      const audience = await privateAudience(deps, key);
      const of = { kind: "verification", receiptId: id, audience } as const;
      try {
        const served = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
          const stored = await latestEvidencePack(tx, of);
          const content = await readVerificationPack(
            tx,
            of,
            { agentId: key.agentId ?? null },
            s,
            stored?.kid ?? null,
          );
          return content === null ? null : servePack(of, content, asStored(stored));
        });
        if (served === null) return problemResponse(c, "not_found");
        if (!served.current)
          await requestSigning(deps, key.orgId, "verification", id, "evidence pack");
        return zipResponse(served.zip, `levyrail-evidence-${id}.zip`);
      } catch (e) {
        if (e instanceof PackTooLargeError) return tooLarge(c);
        throw e;
      }
    },
  );

  // The public pack of a public action receipt. No credential, no header or cookie read; the
  // tenant is the lookup's. The per-IP limit of `/public/*` (app.ts) runs before it. Every refusal
  // is the generic 404 of the public receipt, with no `instance` (the id is a bearer link).
  app.get("/public/receipts/:public_id/evidence-pack", async (c) => {
    const refused = (): Response => {
      const r = notFound();
      r.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
      return r;
    };
    const publicId = c.req.param("public_id");
    if (publicId.length !== 22 || publicId.includes("\0")) return refused();
    const s = settings();
    if (s === null) {
      deps.logger?.error("public evidence pack: LEVYRAIL_RECEIPT_ISSUER is not configured");
      return sendProblem(problem("service_unavailable"), { ...NO_STORE, "Retry-After": "60" });
    }
    try {
      const found = await findPublicReceiptAction(deps.db, publicId);
      if (found === null) return refused();
      const { orgId, actionId } = found;
      const of = { kind: "action", receiptId: actionId, audience: "public" } as const;
      const served = await withOrgSnapshot(deps.db, orgId, async (tx) => {
        const stored = await latestEvidencePack(tx, of);
        const content = await readActionPack(tx, orgId, of, s, stored?.kid ?? null);
        return content === null ? null : servePack(of, content, asStored(stored));
      });
      if (served === null) return refused();
      if (!served.current)
        await requestSigning(deps, orgId, "action", actionId, "public evidence pack");
      return zipResponse(served.zip, `levyrail-evidence-${publicId}.zip`);
    } catch (e) {
      if (e instanceof PackTooLargeError) return problemResponse(c, "pack_too_large");
      // The driver's error names the query and its parameters, the public id among them: neither the
      // error nor its message is logged or passed on.
      deps.logger?.error("public evidence pack: the read failed");
      return sendProblem(problem("internal"), NO_STORE);
    }
  });
}

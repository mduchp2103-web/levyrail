// The evidence pack routes (ADR-034 §4.1, docs/api-spec-v1.md §6.6i):
//   GET /v1/actions/{id}/evidence-pack, GET /v1/verifications/{id}/evidence-pack and
//   GET /public/receipts/{public_id}/evidence-pack.
// The API assembles the ZIP from stored rows and stored signatures only: it signs nothing and calls no
// provider (hard rule 5). A list that is stale or missing is served unsigned and the worker is asked
// for a new signature. The tenant is the credential's, or, on the public route, the database's own
// lookup of the public id (never the request). The audience of the list is decided here and nowhere
// else: a session of `approver` or above reads `private` (with `snapshot/`), every other private
// caller `private_withheld`, the public route `public`.
import {
  type PackContent,
  PackTooLargeError,
  type StoredPack,
  servePack,
} from "@levyrail/evidence-pack";
import {
  type EvidencePackKind,
  type VerifiedApiKey,
  findOwnedAction,
  findPublicReceiptAction,
  verificationOf,
  latestEvidencePack,
  requestEvidencePack,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { readActionPack, readVerificationPack, RevokedKeyError } from "@levyrail/pack-reader";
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
const tooLarge = (c: Context): Response => problemResponse(c, "pack_too_large", {}, NO_STORE);

/**
 * A key the pack names is revoked: the contract cannot list one before its `untrusted_from` (#1401),
 * so the pack cannot be built, and the public key list waits for the same fix (runbook
 * `receipt-signing-keys.md` §5). Nothing about the receipt is said, and the fixed line holds no id.
 */
const keyRevoked = (deps: ApiDeps): Response => {
  deps.logger?.error("evidence pack: a signing key is revoked and cannot be listed yet");
  return sendProblem(problem("service_unavailable"), { ...NO_STORE, "Retry-After": "60" });
};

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

/**
 * Reads the pack's content. A stored list signed by a key that has since been revoked must not turn the
 * whole pack into a `503` (#1401): the receipt's own signatures may use good keys. So the read is repeated
 * once without the list's key; `jwks.json` then lacks it, the stored list cannot match the rows, and its
 * signature is never served. If the receipt's own key is the revoked one the reader throws again.
 */
const readContent = async (
  stored: Awaited<ReturnType<typeof latestEvidencePack>>,
  read: (listKid: string | null) => Promise<PackContent | null>,
): Promise<PackContent | null> => {
  try {
    return await read(stored?.kid ?? null);
  } catch (e) {
    if (e instanceof RevokedKeyError && stored !== null) return read(null);
    throw e;
  }
};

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
      // The lookup comes first: a missing, foreign or sandbox id is the generic 404 whatever the
      // configuration is, and only the caller's own action learns that the issuer is missing.
      const owned = await withOrgSnapshot(
        deps.db,
        key.orgId,
        async (tx) => (await findOwnedAction(tx, principal, id)) !== undefined,
      );
      if (!owned) return notFound();
      deps.logger?.error("evidence pack: LEVYRAIL_RECEIPT_ISSUER is not configured");
      return sendProblem(problem("service_unavailable"), { ...NO_STORE, "Retry-After": "60" });
    }
    const audience = await privateAudience(deps, key);
    const of = { kind: "action", receiptId: id, audience } as const;
    try {
      // The transaction reads; hashing and compressing up to 25 MiB happens after it has closed.
      const read = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
        if ((await findOwnedAction(tx, principal, id)) === undefined) return null;
        const stored = await latestEvidencePack(tx, of);
        const content = await readContent(stored, (kid) => readActionPack(tx, of, s, kid));
        return content === null ? null : { content, stored };
      });
      if (read === null) return notFound();
      const served = servePack(of, read.content, asStored(read.stored));
      if (!served.current) await requestSigning(deps, key.orgId, "action", id, "evidence pack");
      return zipResponse(served.zip, `levyrail-evidence-${id}.zip`);
    } catch (e) {
      if (e instanceof PackTooLargeError) return tooLarge(c);
      if (e instanceof RevokedKeyError) return keyRevoked(deps);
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
      const reader = { agentId: key.agentId ?? null };
      const s = settings();
      if (s === null) {
        // The lookup comes first, as for an action: only a verification the caller may read says that
        // the issuer is missing; any other id is the generic 404.
        const owned = await withOrgSnapshot(
          deps.db,
          key.orgId,
          async (tx) => (await verificationOf(tx, id, reader)) !== null,
        );
        if (!owned) return problemResponse(c, "not_found");
        deps.logger?.error("evidence pack: LEVYRAIL_RECEIPT_ISSUER is not configured");
        return sendProblem(problem("service_unavailable"), { ...NO_STORE, "Retry-After": "60" });
      }
      const audience = await privateAudience(deps, key);
      const of = { kind: "verification", receiptId: id, audience } as const;
      try {
        const read = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
          const stored = await latestEvidencePack(tx, of);
          const content = await readContent(stored, (kid) =>
            readVerificationPack(tx, of, reader, s, kid),
          );
          return content === null ? null : { content, stored };
        });
        if (read === null) return problemResponse(c, "not_found");
        const served = servePack(of, read.content, asStored(read.stored));
        if (!served.current)
          await requestSigning(deps, key.orgId, "verification", id, "evidence pack");
        return zipResponse(served.zip, `levyrail-evidence-${id}.zip`);
      } catch (e) {
        if (e instanceof PackTooLargeError) return tooLarge(c);
        if (e instanceof RevokedKeyError) return keyRevoked(deps);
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
      const read = await withOrgSnapshot(deps.db, orgId, async (tx) => {
        const stored = await latestEvidencePack(tx, of);
        const content = await readContent(stored, (kid) => readActionPack(tx, of, s, kid));
        return content === null ? null : { content, stored };
      });
      if (read === null) return refused();
      const served = servePack(of, read.content, asStored(read.stored));
      if (!served.current)
        await requestSigning(deps, orgId, "action", actionId, "public evidence pack");
      return zipResponse(served.zip, `levyrail-evidence-${publicId}.zip`);
    } catch (e) {
      if (e instanceof PackTooLargeError) return tooLarge(c);
      if (e instanceof RevokedKeyError) return keyRevoked(deps);
      // The driver's error names the query and its parameters, the public id among them: neither the
      // error nor its message is logged or passed on.
      deps.logger?.error("public evidence pack: the read failed");
      return sendProblem(problem("internal"), NO_STORE);
    }
  });
}

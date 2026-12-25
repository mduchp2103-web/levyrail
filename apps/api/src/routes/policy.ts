// The policy of an org (docs/api-spec-v1.md §4.5; ADR-008 §2.1–§2.3): one document per org in
// immutable versions. A person publishes a new version; any credential of the org reads the
// active one. The org and the author come from the credential (hard rule 2).
import { jcs, jcsSha256 } from "@levyrail/contracts";
import { PolicyDocument, PolicyVersion, PublishPolicyResponse } from "@levyrail/contracts/api";
import {
  PolicyVersionConflict,
  insertPolicyVersion,
  insertPolicyVersionIf,
  latestPolicyVersion,
  memberRole,
  users,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { type Env, requireScope, requireScopeFor } from "../auth.js";
import { credentialRole } from "../auth/credential-role.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { parseBody } from "./actions.js";

/** The canonical document is at most 64 KiB (docs/api-spec-v1.md §4.5). */
const MAX_CANONICAL_BYTES = 64 * 1024;
// The document is kept as sent: `z.record` would drop an own `__proto__` key, and the contract
// refuses that key as an unknown one (review of #531, S1). Only "a plain object" is asked here;
// what it holds is `PolicyDocument`'s to judge.
export const PlainDocument = z.custom<Record<string, unknown>>(
  (v) => typeof v === "object" && v !== null && !Array.isArray(v),
);
const Body = z.object({ document: PlainDocument }).strict();
// `PUT /v1/policy` (ADR-026 §2.5): both members are required and the object is closed. The shape is
// checked here (`400`); what the document holds is `checkedPolicyDocument`'s to judge (`422`).
const PutBody = z
  .object({ if_version: z.number().int().min(1).nullable(), document: PlainDocument })
  .strict();

/**
 * The document as a publish accepts it (§4.5), or `422 invalid_policy`. One check for the publish
 * and for the preview (§4.5a), so a draft the preview takes is a draft a publish takes.
 */
export function checkedPolicyDocument(
  c: Context<Env>,
  document: unknown,
): PolicyDocument | Response {
  const parsed = PolicyDocument.safeParse(document);
  if (!parsed.success) {
    // Where and what kind, never a value or a key of the document: a zod message for an
    // unknown key quotes the key, which may be anything a client sent (review of #531, 1).
    // Every part is cut short and the whole detail has a ceiling.
    const part = (v: PropertyKey) =>
      String(v)
        .replace(/[^a-z0-9_.-]/gi, "?")
        .slice(0, 40);
    const why = parsed.error.issues
      .slice(0, 10)
      .map((i) => `${i.path.map(part).join(".") || "document"}: ${i.code}`)
      .join("; ")
      .slice(0, 1_000);
    return problemResponse(c, "invalid_policy", { detail: why });
  }
  if (new TextEncoder().encode(jcs(parsed.data)).length > MAX_CANONICAL_BYTES)
    return problemResponse(c, "invalid_policy", {
      detail: "the canonical document is over 64 KiB",
    });
  return parsed.data;
}

export function registerPolicyRoutes(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/v1/policy", requireScope(deps, "actions:read"), async (c) => {
    const key = c.get("auth");
    const row = await withOrgSnapshot(deps.db, key.orgId, (tx) =>
      latestPolicyVersion(tx, key.orgId),
    );
    const out = PolicyVersion.safeParse(
      row === null
        ? { version: null }
        : {
            version: row.version,
            document_hash: row.documentHash,
            created_at: row.createdAt.toISOString(),
            document: row.document,
          },
    );
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    if (!out.success) throw new Error("policy version does not match its contract");
    return c.json(out.data, 200);
  });

  // A person publishes; an agent key is `wrong_principal_kind` whatever its scopes (§4.5): the
  // scope asked of an agent key is `actions:read`, which every self-service agent key holds, so
  // the refusal below is its answer. A key that holds even less is `forbidden_scope`: still
  // refused, only the code differs (review of #531, 3).
  app.post(
    "/v1/policy/versions",
    requireScopeFor(deps, (k) => (k.userId === undefined ? "actions:read" : "policies:write")),
    async (c) => {
      const key = c.get("auth");
      if (key.userId === undefined)
        return problemResponse(c, "wrong_principal_kind", {
          detail: "needs a person's credential",
        });
      // ADR-017 §2.2: needs `admin`, read before the body (spec §6.3b).
      const refused = requireRole(c, await credentialRole(deps, key), "admin");
      if (refused !== null) return refused;
      const body = await parseBody(c, Body);
      if (body instanceof Response) return body;
      const parsed = checkedPolicyDocument(c, body.document);
      if (parsed instanceof Response) return parsed;
      const orgId = key.orgId;
      const userId = key.userId;
      const row = await withOrg(deps.db, orgId, (tx) =>
        insertPolicyVersion(tx, {
          orgId,
          document: parsed,
          documentHash: jcsSha256(parsed),
          createdByUserId: userId,
        }),
      );
      const out = PublishPolicyResponse.parse({
        version: row.version,
        document_hash: row.documentHash,
        created_at: row.createdAt.toISOString(),
      });
      return c.json(out, 201);
    },
  );

  // A person publishes from the version they saw (ADR-026 §2.5). The order of refusals is part of the
  // contract: credential, CSRF (a session; the shared check, made with the credential), scope, role,
  // the body shape, the document, and last the version. A conflict rolls the row and the version number back.
  app.put(
    "/v1/policy",
    requireScopeFor(deps, (k) => (k.userId === undefined ? "actions:read" : "policies:write")),
    async (c) => {
      const key = c.get("auth");
      if (key.userId === undefined)
        return problemResponse(c, "wrong_principal_kind", {
          detail: "needs a person's credential",
        });
      const orgId = key.orgId;
      const userId = key.userId;
      // A key carries its user's role; a session does not, so the role is read, as the org (RLS).
      const role =
        key.role ??
        memberRole(
          (
            await withOrgSnapshot(deps.db, orgId, (tx) =>
              tx.select({ role: users.role }).from(users).where(eq(users.id, userId)),
            )
          )[0]?.role,
        );
      const refused = requireRole(c, role, "admin");
      if (refused !== null) return refused;
      const body = await parseBody(c, PutBody);
      if (body instanceof Response) return body;
      const parsed = checkedPolicyDocument(c, body.document);
      if (parsed instanceof Response) return parsed;
      let row;
      try {
        row = await withOrg(deps.db, orgId, (tx) =>
          insertPolicyVersionIf(tx, {
            orgId,
            document: parsed,
            documentHash: jcsSha256(parsed),
            createdByUserId: userId,
            ifVersion: body.if_version,
          }),
        );
      } catch (e) {
        // The error left the transaction, so nothing was written (the row and the increment are
        // rolled back). A serialization failure is not this error and stays a generic failure.
        if (e instanceof PolicyVersionConflict)
          return problemResponse(c, "policy_version_conflict", {});
        throw e;
      }
      const out = PublishPolicyResponse.parse({
        version: row.version,
        document_hash: row.documentHash,
        created_at: row.createdAt.toISOString(),
      });
      return c.json(out, 201);
    },
  );
}

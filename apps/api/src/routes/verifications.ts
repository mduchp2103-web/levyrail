// Verify only, the write side (ADR-032 §3.2, docs/api-spec-v1.md §4.20): `POST /v1/verifications`
// records a claim ("this object looks like this, and was made since then"), has the worker read the
// provider and answers the verdict. It sends the provider nothing but reads. The tenant, the agent
// and the key come from the credential, never from the body (rule 2).
import {
  type ProblemCode,
  jcsSha256,
  parseAgentIdempotencyKey,
  parseIdempotencyKey,
  uuidv7,
} from "@levyrail/contracts";
import { CreateVerificationRequest, VerificationV1 } from "@levyrail/contracts/api";
import {
  type ApiKeyScope,
  type VerificationRow,
  VerificationDbError,
  VerificationRefused,
  createVerification,
  memberRole,
  users,
  verificationOf,
  withOrg,
} from "@levyrail/db";
import { AdapterPayloadError } from "@levyrail/actions-core";
import { and, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { type Env, requireScopeFor } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { POLL_MS, SYNC_WAIT_MS, expectedSha256 } from "../verification-ports.js";
import { parseBody } from "./actions.js";

/** A person's key is stored as `user:<uuid>:<key>`, at most 255 characters (spec §1.6). */
const PERSON_KEY_MAX = 213;
const MAX_BACK_MS = 7 * 24 * 3_600_000;
const MAX_AHEAD_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The scope a call needs (ADR-032 §3.2). Open maintainer decision (C3, #4 8000605980): a new scope
 * `verifications:write` (needs a migration and a v1 freeze exception) or none, with an agent's
 * `actions:write` and a person's role check. One place to change.
 */
const AGENT_WRITE_SCOPE: ApiKeyScope = "actions:write";
const PERSON_WRITE_SCOPE: ApiKeyScope = "approvals:decide";

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

/** The record as the API shows it, checked against its contract before it is sent (§3.2–§3.8). */
export function verificationBody(v: VerificationRow): VerificationV1 {
  const done = v.state === "done";
  return VerificationV1.parse({
    verification_id: v.id,
    state: v.state,
    type: v.type,
    provider: v.provider,
    account: v.accountId,
    object_id: v.objectId,
    since: v.since.toISOString(),
    since_by: "caller",
    tier: v.tier,
    verdict: v.verdict,
    code: v.code,
    failed: v.failed,
    counts: {},
    ...(v.code === "same_second_as_token" ? { hint: "send an earlier since" } : {}),
    matched_by: v.matchedBy,
    duplicate_of: v.duplicateOf,
    rechecks_of: v.rechecksOf,
    external: v.external ?? null,
    cost: { state: "known", amount_micros: "0" },
    // The signer (C1) comes later: a decided record says so rather than claiming a signature.
    signature: done ? "pending" : null,
    created_at: v.createdAt.toISOString(),
    decided_at: v.decidedAt === null ? null : v.decidedAt.toISOString(),
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function registerVerificationRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const syncWaitMs = deps.verification?.syncWaitMs ?? SYNC_WAIT_MS;
  const pollMs = deps.verification?.pollMs ?? POLL_MS;

  app.post(
    "/v1/verifications",
    // An agent key needs the write scope; a person (a session or a key) is held to the role
    // `approver`, read at each call, below (§3.2).
    requireScopeFor(deps, (k) =>
      k.agentId !== undefined
        ? AGENT_WRITE_SCOPE
        : k.userId !== undefined
          ? PERSON_WRITE_SCOPE
          : null,
    ),
    async (c) => {
      const key = c.get("auth");
      const orgId = key.orgId;
      // The registry and the hash key come from the deployment; without them nothing is stored and
      // nothing passes (no weaker hash, no guessed type).
      const ports = deps.verification;
      if (ports === undefined || ports.hashKey === undefined) return fail(c, "service_unavailable");

      let idempotencyKey: string;
      if (key.agentId !== undefined) {
        const idem = parseAgentIdempotencyKey(c.req.header("Idempotency-Key"));
        if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
        idempotencyKey = idem.key;
      } else if (key.userId !== undefined) {
        const userId = key.userId;
        // A key carries its user's role; a session does not, so the role is read, as the org (RLS).
        const role =
          key.role ??
          memberRole(
            (
              await withOrg(deps.db, orgId, (tx) =>
                tx
                  .select({ role: users.role })
                  .from(users)
                  .where(and(eq(users.id, userId), eq(users.orgId, orgId))),
              )
            )[0]?.role,
          );
        const refused = requireRole(c, role, "approver");
        if (refused !== null) return refused;
        const idem = parseIdempotencyKey(c.req.header("Idempotency-Key"));
        if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
        if (idem.key.length > PERSON_KEY_MAX)
          return problemResponse(c, "validation_failed", {
            errors: [
              {
                path: "header.Idempotency-Key",
                message: `a person's key is 1-${String(PERSON_KEY_MAX)} characters`,
              },
            ],
          });
        // `create_verification` stores it as `user:<user id>:<key>` itself (0153, ADR-032 §3.2).
        idempotencyKey = idem.key;
      } else {
        return fail(c, "wrong_principal_kind", "needs an agent key or a person's credential");
      }
      // A verification is nothing without a signed receipt, and a sandbox signs none (ADR-018 §3).
      if (key.sandbox === true) return fail(c, "sandbox_not_verifiable");

      const body = await parseBody(c, CreateVerificationRequest);
      if (body instanceof Response) return body;

      const registered = ports.typeOf(body.type);
      if (registered === null) return fail(c, "type_not_verifiable");

      let prepared: ReturnType<typeof registered.prepare>;
      try {
        prepared = registered.prepare(body.expected);
      } catch (e) {
        if (e instanceof AdapterPayloadError)
          return problemResponse(c, "invalid_payload", { detail: e.code });
        throw e;
      }
      if (
        prepared.account !== null &&
        body.account !== undefined &&
        prepared.account !== body.account
      )
        return fail(c, "account_mismatch");

      // The object rule of the type (§3.2): who names the object, and whether the caller may.
      let objectId: string | null;
      switch (registered.objectRule) {
        case "from_caller":
          if (body.object === undefined) return fail(c, "object_required");
          objectId = body.object.id;
          break;
        case "in_payload":
          objectId = prepared.objectId;
          if (objectId === null) throw new Error("type of the registry names no object id");
          if (body.object !== undefined && body.object.id !== objectId)
            return fail(c, "object_mismatch");
          break;
        case "by_key":
          if (body.object !== undefined) return fail(c, "object_not_accepted");
          objectId = null;
          break;
      }

      const t = now();
      const since = new Date(body.since);
      if (
        since.getTime() < t.getTime() - MAX_BACK_MS ||
        since.getTime() > t.getTime() + MAX_AHEAD_MS
      )
        return fail(c, "invalid_since");

      let created: { verificationId: string; replayed: boolean };
      try {
        created = await withOrg(deps.db, orgId, (tx) =>
          createVerification(tx, {
            id: uuidv7(),
            orgId,
            agentId: key.agentId ?? null,
            apiKeyId: key.keyId,
            userId: key.userId ?? null,
            type: body.type,
            provider: registered.provider,
            accountId: body.account ?? null,
            objectId,
            since,
            tier: body.tier,
            wait: body.wait,
            external: body.external ?? null,
            idempotencyKey,
            requestSha256: jcsSha256(body),
            expectedSha256: expectedSha256(ports.hashKey as Uint8Array, orgId, body.expected),
            payload: prepared.payload,
          }),
        );
      } catch (e) {
        if (e instanceof VerificationRefused) return refusal(c, e.refusal);
        if (e instanceof VerificationDbError) {
          deps.logger?.error(`verifications: create failed code=${e.code ?? "none"}`);
          return fail(c, "service_unavailable");
        }
        throw e;
      }

      const read = () =>
        withOrg(deps.db, orgId, (tx) =>
          verificationOf(tx, created.verificationId, { agentId: key.agentId ?? null }),
        );
      let row = await read();
      // `sync` waits for the worker's read, up to the limit; the answer is never a guess (§3.2).
      if (!created.replayed && body.wait === "sync") {
        const until = Date.now() + syncWaitMs;
        while (row !== null && row.state !== "done" && Date.now() < until) {
          await sleep(pollMs);
          row = await read();
        }
      }
      if (row === null) throw new Error("verification not found after create");
      const answer = verificationBody(row);
      const status = created.replayed ? 200 : row.state === "done" ? 201 : 202;
      return c.json(answer, status, {
        "Cache-Control": "no-store",
        ...(status === 201 ? { Location: `/v1/verifications/${row.id}` } : {}),
      });
    },
  );

  app.get(
    "/v1/verifications/:id",
    // `actions:read`, as `GET /v1/actions/{id}` (§3.2, spec §1.4); agent keys that verify hold it.
    requireScopeFor(deps, (k) =>
      k.agentId !== undefined || k.userId !== undefined ? "actions:read" : null,
    ),
    async (c) => {
      const key = c.get("auth");
      const id = c.req.param("id");
      if (!UUID.test(id)) return problemResponse(c, "not_found");
      const row = await withOrg(deps.db, key.orgId, (tx) =>
        verificationOf(tx, id, { agentId: key.agentId ?? null }),
      );
      if (row === null) return problemResponse(c, "not_found");
      return c.json(verificationBody(row), 200, { "Cache-Control": "no-store" });
    },
  );
}

function refusal(c: Context<Env>, why: VerificationRefused["refusal"]): Response {
  switch (why) {
    case "sandbox_not_verifiable":
      return fail(c, "sandbox_not_verifiable");
    case "invalid_since":
      return fail(c, "invalid_since");
    case "idempotency_key_mismatch":
      return fail(c, "idempotency_key_mismatch");
    case "insufficient_role":
      return problemResponse(c, "insufficient_role", { required_role: "approver" });
    case "not_found":
      return problemResponse(c, "not_found");
  }
}

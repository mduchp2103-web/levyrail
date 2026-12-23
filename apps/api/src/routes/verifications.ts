// Verify only, the write side (ADR-032 §3.2, docs/api-spec-v1.md §4.20): `POST /v1/verifications`
// records a claim ("this object looks like this, and was made since then"), has the worker read the
// provider and answers the verdict. It sends the provider nothing but reads. The tenant, the agent
// and the key come from the credential, never from the body (rule 2).
import {
  type Json,
  type ProblemCode,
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
  connectorAccountFor,
  type ConnectorProvider,
} from "@levyrail/db";
import { AdapterPayloadError } from "@levyrail/actions-core";
import { and, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { type Env, requireScopeFor } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { expectedSha256, requestSha256 } from "../verification-ports.js";
import { DEFAULT_REGISTRY } from "./delegated.js";

const SYNC_WAIT_MS = 10_000;
const POLL_MS = 200;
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
  const registry = deps.registry ?? DEFAULT_REGISTRY;
  const syncWaitMs = deps.verifyWait?.syncWaitMs ?? SYNC_WAIT_MS;
  const pollMs = deps.verifyWait?.pollMs ?? POLL_MS;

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
      // The hash key comes from the deployment; without it nothing is stored (no weaker hash).
      const hashKey = deps.verifyHashKey;
      if (hashKey === undefined) return fail(c, "service_unavailable");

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

      // Only what the registry lists as verifiable, and not a reverse type (`null`, §3.2).
      const verifiable = registry.verifiable(body.type);
      if (verifiable === null) return fail(c, "type_not_verifiable");

      // The adapter's own `prepare`, as on `POST /v1/actions`; only its payload is used (§3.2).
      let payload: { readonly [key: string]: Json };
      try {
        payload = verifiable.adapter.prepare(
          body.expected as { readonly [key: string]: Json },
        ).payload;
      } catch (e) {
        if (e instanceof AdapterPayloadError)
          return problemResponse(c, "invalid_payload", { detail: e.code });
        throw e;
      }
      const inner = body.expected.account;
      if (typeof inner === "string" && body.account !== undefined && inner !== body.account)
        return fail(c, "account_mismatch");

      // The object rule of the type (§3.2): who names the object, and whether the caller may. Ids
      // are compared in the provider's one spelling (`canonicalObjectId`), stored in it too.
      const rule = verifiable.rule;
      let objectId: string | null = null;
      switch (rule.kind) {
        case "from_caller": {
          if (body.object === undefined) return fail(c, "object_required");
          objectId = (rule.canonicalObjectId ?? ((id: string) => id))(body.object.id);
          if (objectId === null)
            return problemResponse(c, "invalid_payload", { detail: "object_id_malformed" });
          break;
        }
        case "in_payload": {
          const canon = rule.canonicalObjectId ?? ((id: string) => id);
          const own = rule.objectIdOf(payload);
          objectId = own === null ? null : canon(own);
          if (objectId === null)
            return problemResponse(c, "invalid_payload", { detail: "object_id_malformed" });
          if (body.object !== undefined && canon(body.object.id) !== objectId)
            return fail(c, "object_mismatch");
          break;
        }
        case "by_key":
          if (body.object !== undefined) return fail(c, "object_not_accepted");
          if (rule.objectKeyOf(payload) === null)
            return problemResponse(c, "invalid_payload", { detail: "object_key_missing" });
          break;
      }

      const t = now();
      const since = new Date(body.since);
      if (
        since.getTime() < t.getTime() - MAX_BACK_MS ||
        since.getTime() > t.getTime() + MAX_AHEAD_MS
      )
        return fail(c, "invalid_since");

      let created: { verificationId: string; replayed: boolean } | "unknown_account";
      try {
        created = await withOrg(deps.db, orgId, async (tx) => {
          // The credential's account: the org's live one for the provider, never another org's
          // (RLS) and never picked by the worker. A named `account` must be that one, else 404 as
          // for an unknown or foreign one (ADR-032 §3.2). None live: stored as null, and the read
          // ends `no_credential` (C1, 8006596640).
          const account = await connectorAccountFor(
            tx,
            orgId,
            verifiable.provider as ConnectorProvider,
            null,
          );
          if (body.account !== undefined && account?.id !== body.account) return "unknown_account";
          return createVerification(tx, {
            id: uuidv7(),
            orgId,
            agentId: key.agentId ?? null,
            apiKeyId: key.keyId,
            userId: key.userId ?? null,
            type: body.type,
            provider: verifiable.provider,
            accountId: account?.id ?? null,
            objectId,
            since,
            tier: body.tier,
            wait: body.wait,
            external: body.external ?? null,
            idempotencyKey,
            requestSha256: requestSha256(hashKey, orgId, body),
            expectedSha256: expectedSha256(hashKey, orgId, body.expected),
            payload,
          });
        });
      } catch (e) {
        if (e instanceof VerificationRefused) return refusal(c, e.refusal);
        if (e instanceof VerificationDbError) {
          deps.logger?.error(`verifications: create failed code=${e.code ?? "none"}`);
          return fail(c, "service_unavailable");
        }
        throw e;
      }
      if (created === "unknown_account") return fail(c, "not_found");
      const made = created;

      const read = () =>
        withOrg(deps.db, orgId, (tx) =>
          verificationOf(tx, made.verificationId, { agentId: key.agentId ?? null }),
        );
      let row = await read();
      // `sync` waits for the worker's read, up to the limit; the answer is never a guess (§3.2).
      if (!made.replayed && body.wait === "sync") {
        const until = Date.now() + syncWaitMs;
        while (row !== null && row.state !== "done" && Date.now() < until) {
          await sleep(pollMs);
          row = await read();
        }
      }
      if (row === null) throw new Error("verification not found after create");
      const answer = verificationBody(row);
      const status = made.replayed ? 200 : row.state === "done" ? 201 : 202;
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

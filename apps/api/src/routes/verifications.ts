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
  VerificationQuotaExceeded,
  VerificationRefused,
  createVerification,
  secondsToQuotaReset,
  memberRole,
  users,
  verificationOf,
  verificationPublicationOf,
  verificationSignature,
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
import { parseBody } from "./actions.js";
import { DEFAULT_REGISTRY } from "./delegated.js";

const SYNC_WAIT_MS = 10_000;
/** How long `POST /v1/verifications` may take at most: its sync wait plus time to answer (T14: the request budget must not end first). */
export const verifySyncBudgetMs = (deps: { verifyWait?: { syncWaitMs?: number } }, base: number) =>
  Math.max(base, (deps.verifyWait?.syncWaitMs ?? SYNC_WAIT_MS) + 3_000);
const POLL_MS = 200;

/** A person's key is stored as `user:<uuid>:<key>`, at most 255 characters (spec §1.6). */
const PERSON_KEY_MAX = 213;
/**
 * The providers of which an org holds one account per site, guild, tenant or store
 * (`connectorAccountFor`): the account is found by a host taken from the payload, and no verify
 * rule gives one yet. A type of such a provider is refused (`type_not_verifiable`) until its rule
 * does, rather than reading with no account or the wrong one (C4's S1 on #1975; C1 adds
 * `hostOf(payload)` to the rule with the first such type).
 */
const PER_HOST_PROVIDERS: readonly string[] = ["search_console", "discord", "teams", "woocommerce"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The scope a call needs (ADR-032 §3.2, maintainer decision 8001400072): no new scope. An agent's
 * key needs `actions:write`; a person's (session or key) needs `approvals:decide` and the
 * `approver` role, read at each call.
 */
const AGENT_WRITE_SCOPE: ApiKeyScope = "actions:write";
const PERSON_WRITE_SCOPE: ApiKeyScope = "approvals:decide";

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

/**
 * The record as the API shows it, checked against its contract before it is sent (§3.2–§3.8).
 * `publication` is given only by the owner's read (`GET /v1/verifications/{id}`, ADR-032 §3.6a):
 * `POST /v1/verifications` never sends `public` or `public_id`.
 */
export function verificationBody(
  v: VerificationRow,
  signature: { kid: string; jws: string } | null = null,
  publication?: { public: boolean; publicId: string | null },
): VerificationV1 {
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
    // A decided record carries its signature once the signer has written it (§3.6) and says
    // "pending" until then; nothing is signed while it is read.
    signature: done ? (signature ?? "pending") : null,
    created_at: v.createdAt.toISOString(),
    decided_at: v.decidedAt === null ? null : v.decidedAt.toISOString(),
    ...(publication === undefined
      ? {}
      : { public: publication.public, public_id: publication.publicId }),
  });
}

/** The record for this reader and, once it is decided, its signature, in the one transaction. */
async function readWithSignature(
  tx: Parameters<typeof verificationOf>[0],
  id: string,
  agentId: string | null,
): Promise<{ row: VerificationRow; signature: { kid: string; jws: string } | null } | null> {
  const row = await verificationOf(tx, id, { agentId });
  if (row === null) return null;
  return { row, signature: row.state === "done" ? await verificationSignature(tx, id) : null };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The free limit of new verifications a day, one default for the route and for `GET /v1/usage`. */
export const DEFAULT_DAILY_VERIFICATIONS = 20;

export function registerVerificationRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const registry = deps.registry ?? DEFAULT_REGISTRY;
  const syncWaitMs = deps.verifyWait?.syncWaitMs ?? SYNC_WAIT_MS;
  const pollMs = deps.verifyWait?.pollMs ?? POLL_MS;
  const dailyLimit = deps.dailyVerificationLimit ?? DEFAULT_DAILY_VERIFICATIONS;
  if (!Number.isInteger(dailyLimit) || dailyLimit < 0 || dailyLimit > 1_000_000)
    throw new RangeError("dailyVerificationLimit must be an integer from 0 to 1 000 000");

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
      // The table stores a key without a space (0151: `^[!-~]+$`) while the parser allows one
      // (T10, ops #2): refused here as a 400, never a 503 that no retry cures.
      if (idempotencyKey.includes(" "))
        return problemResponse(c, "validation_failed", {
          errors: [
            {
              path: "header.Idempotency-Key",
              message: "no spaces in the key on this route (printable ASCII from ! to ~)",
            },
          ],
        });
      // A verification is nothing without a signed receipt, and a sandbox signs none (ADR-018 §3).
      if (key.sandbox === true) return fail(c, "sandbox_not_verifiable");

      const body = await parseBody(c, CreateVerificationRequest);
      if (body instanceof Response) return body;

      // Only what the registry lists as verifiable, and not a reverse type (`null`, §3.2).
      const verifiable = registry.verifiable(body.type);
      if (verifiable === null || PER_HOST_PROVIDERS.includes(verifiable.provider))
        return fail(c, "type_not_verifiable");

      // The adapter's own `prepare`, as on `POST /v1/actions` (§3.2). What is stored is its
      // `{ payload_schema, payload }` and not `target`: the worker rebuilds the §3.4 snapshot from
      // exactly that form, and anything else ends `payload_gone` (C1, 8006355675, 8008613302).
      let payload: { readonly [key: string]: Json };
      let stored: { readonly payload_schema: string; readonly payload: typeof payload };
      try {
        const prepared = verifiable.adapter.prepare(
          body.expected as { readonly [key: string]: Json },
        );
        payload = prepared.payload;
        stored = { payload_schema: prepared.payload_schema, payload };
      } catch (e) {
        if (e instanceof AdapterPayloadError)
          return problemResponse(c, "invalid_payload", { detail: e.code });
        throw e;
      }
      const inner = body.expected.account;
      // "absent or equal to the top-level `account`" (§3.2): naming an account inside `expected`
      // while the body names none (or another) is a mismatch, never a second way to pick one.
      if (typeof inner === "string" && inner !== body.account) return fail(c, "account_mismatch");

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

      // `since` is checked by the database against its own clock, after a replay is answered
      // (LRV02, §3.2): a replay of a stored record must not turn into a 422 as the window moves.
      const since = new Date(body.since);

      // Both hashes before the transaction: a value JCS cannot serialise (a lone surrogate) is the
      // caller's payload, a 422, not a 500.
      let requestHash: string;
      let expectedHash: string;
      try {
        requestHash = requestSha256(hashKey, orgId, body);
        expectedHash = expectedSha256(hashKey, orgId, body.expected);
      } catch (e) {
        if (e instanceof TypeError)
          return problemResponse(c, "invalid_payload", { detail: "not_canonical" });
        throw e;
      }

      let created: { verificationId: string; replayed: boolean };
      try {
        created = await withOrg(deps.db, orgId, async (tx) => {
          // The credential's account: a named one goes to the database, which answers a replay
          // first and then checks it is the org's own live account of the provider (404 as for an
          // unknown or foreign one, §3.2). None named: the org's live one, never picked by the
          // worker; none live stores null and the read ends `no_credential` (C1, 8006596640).
          const accountId =
            body.account ??
            (await connectorAccountFor(tx, orgId, verifiable.provider as ConnectorProvider, null))
              ?.id ??
            null;
          return createVerification(tx, {
            id: uuidv7(),
            orgId,
            agentId: key.agentId ?? null,
            apiKeyId: key.keyId,
            userId: key.userId ?? null,
            type: body.type,
            provider: verifiable.provider,
            accountId,
            objectId,
            since,
            tier: body.tier,
            wait: body.wait,
            external: body.external ?? null,
            idempotencyKey,
            requestSha256: requestHash,
            expectedSha256: expectedHash,
            payload: stored,
            maxPerDay: dailyLimit,
          });
        });
      } catch (e) {
        if (e instanceof VerificationRefused) return refusal(c, e.refusal);
        if (e instanceof VerificationQuotaExceeded) {
          // Nothing was stored (the statement rolled back). Retry-After is asked from the database,
          // whose clock decides the day of the count, as for the daily action quota (actions.ts).
          let seconds: number;
          try {
            seconds = await secondsToQuotaReset(deps.db);
          } catch (cause) {
            deps.logger?.error("verifications: quota reset time unreadable", cause);
            return problemResponse(c, "service_unavailable", { detail: "try again later" });
          }
          return problemResponse(
            c,
            "quota_exceeded",
            { detail: "The daily verification limit of this organization is used up." },
            { "Retry-After": String(seconds) },
          );
        }
        if (e instanceof VerificationDbError) {
          deps.logger?.error(`verifications: create failed code=${e.code ?? "none"}`);
          return fail(c, "service_unavailable");
        }
        throw e;
      }
      const made = created;

      const read = () =>
        withOrg(deps.db, orgId, (tx) =>
          readWithSignature(tx, made.verificationId, key.agentId ?? null),
        );
      let found = await read();
      // `sync` waits for the worker's read, up to the limit; the answer is never a guess (§3.2).
      if (!made.replayed && body.wait === "sync") {
        const until = Date.now() + syncWaitMs;
        while (
          found !== null &&
          found.row.state !== "done" &&
          Date.now() < until &&
          !c.req.raw.signal.aborted
        ) {
          await sleep(pollMs);
          found = await read();
        }
      }
      if (found === null) throw new Error("verification not found after create");
      const { row } = found;
      const answer = verificationBody(row, found.signature);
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
      // A sandbox key never reads a real verification, its own agent's included: the same generic
      // 404 as an unknown id (ADR-014 §2.3; ADR-032 §3.2 follows the action read).
      if (key.sandbox === true) return problemResponse(c, "not_found");
      const found = await withOrg(deps.db, key.orgId, async (tx) => {
        const read = await readWithSignature(tx, id, key.agentId ?? null);
        if (read === null) return null;
        // The owner's read only (ADR-032 §3.6a): true and the id only while the public read answers
        // that id. Asked only for a row `verificationOf` returned, as `verificationPublicationOf`
        // requires. Both read the session's own org, so no row here means the two disagree: it is
        // logged and reads as not public, never as public.
        const publication = await verificationPublicationOf(tx, id);
        if (publication === null) {
          deps.logger?.error("verifications: publication state missing for a readable row");
          return { ...read, publication: { public: false, publicId: null } };
        }
        return { ...read, publication };
      });
      if (found === null) return problemResponse(c, "not_found");
      return c.json(verificationBody(found.row, found.signature, found.publication), 200, {
        "Cache-Control": "no-store",
      });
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

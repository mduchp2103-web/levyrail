// Propose the undo of an action (ADR-020 §3.5, docs/api-spec-v1.md §4.1b): a new action that
// reverses `{id}`, built by Levyrail from the original's row, snapshot and stored evidence
// (`proposeUndo`), never from the request. The route adds what `proposeUndo` leaves to its caller:
// the principal and its role, the `Idempotency-Key` (a person's namespace, an agent's `user:`
// refusal), the claim of that key, and the kill switch of the calling key.
import {
  type ProblemCode,
  normalizeText,
  parseAgentIdempotencyKey,
  parseIdempotencyKey,
  problem,
  requestFingerprint,
} from "@levyrail/contracts";
import { UndoActionRequest, type UndoActionResponse } from "@levyrail/contracts/api";
import {
  ActionError,
  KillSwitchActive,
  type UndoPrincipal,
  UndoRefused,
  actions,
  beginIdempotent,
  completeIdempotent,
  killSwitchCovers,
  memberRole,
  proposeUndo,
  secondsToQuotaReset,
  users,
  withOrg,
} from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { type Env, requireScopeFor } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse, sendProblem } from "../problems.js";
import { DEFAULT_DAILY_ACTIONS, notFound, parseBody } from "./actions.js";
import { busyAnswer, databaseBusy } from "./database-busy.js";
import { DEFAULT_REGISTRY } from "./delegated.js";

/** The offer of an undo lasts as long as the longest forward proposal may ask (spec §4.1). */
export const UNDO_OFFER_MS = 7 * 24 * 3_600_000;
/** A person's key is stored as `user:<uuid>:<key>`, at most 255 characters (spec §1.6). */
export const PERSON_KEY_MAX = 213;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

/** What the transaction decided: the answer, or a problem to send (nothing was written). */
type Outcome =
  | { readonly kind: "answer"; readonly body: UndoActionResponse; readonly created: boolean }
  | { readonly kind: "problem"; readonly code: ProblemCode };

export function registerUndoRoute(app: Hono<Env>, deps: ApiDeps): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const dailyActionLimit = deps.dailyActionLimit ?? DEFAULT_DAILY_ACTIONS;

  app.post(
    "/v1/actions/:id/undo",
    // An agent key needs actions:write; a person (a session or a human key) approvals:decide.
    requireScopeFor(deps, (k) =>
      k.agentId !== undefined
        ? "actions:write"
        : k.userId !== undefined
          ? "approvals:decide"
          : null,
    ),
    async (c) => {
      const key = c.get("auth");
      const id = c.req.param("id");
      const orgId = key.orgId;
      let principal: UndoPrincipal;
      let idempotencyKey: string;
      /** A person's stored key, claimed in `idempotency_keys` (ADR-020 §2.1); null for an agent. */
      let claimKey: string | null;
      if (key.agentId !== undefined) {
        // `user:` is refused here, before any claim (#1647): it is a person's namespace.
        const idem = parseAgentIdempotencyKey(c.req.header("Idempotency-Key"));
        if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
        principal = {
          kind: "agent",
          orgId,
          agentId: key.agentId,
          ...(key.sandbox === true ? { sandbox: true } : {}),
        };
        idempotencyKey = idem.key;
        // No claim row: the claim table is org-wide, so two agents' equal keys would collide. An
        // agent's key is serialised by `actions`' unique (org, agent, key) and `proposeUndo`'s
        // replay, as on `POST /v1/actions`.
        claimKey = null;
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
        principal = { kind: "person", orgId, userId };
        idempotencyKey = idem.key;
        // As stored on the action (ADR-020 §2.1): a person's namespace in the org-wide claim table.
        // One person's two concurrent requests for originals of two agents are two `actions` keys
        // (the unique key includes the agent), so this row is what serialises them.
        claimKey = `user:${userId}:${idem.key}`;
      } else {
        return fail(c, "wrong_principal_kind", "needs an agent key or a person's credential");
      }
      const body = await parseBody(c, UndoActionRequest, {});
      if (body instanceof Response) return body;
      if (!UUID.test(id)) return notFound();
      const summary = body.summary === undefined ? null : normalizeText(body.summary);
      const path = `/v1/actions/${id}/undo`;
      const fingerprint = requestFingerprint("POST", path, { summary });
      const t = now();
      let out: Outcome;
      try {
        // One transaction: the claim of a person's key, the proposal and the stored answer commit
        // together or not at all. A concurrent request with the same key waits on the claim's row,
        // then finds the stored undo; a refusal rolls the claim back, so no key is left in flight.
        out = await withOrg(deps.db, orgId, async (tx): Promise<Outcome> => {
          const claim =
            claimKey === null
              ? null
              : await beginIdempotent(tx, orgId, claimKey, "POST", path, fingerprint, t);
          if (claim?.outcome === "mismatch")
            return { kind: "problem", code: "idempotency_key_mismatch" };
          if (claim?.outcome === "in_flight")
            return { kind: "problem", code: "idempotency_key_in_flight" };
          // The calling key's switch (left to the caller by `proposeUndo`; the org's and the
          // original key's are checked there). A replay is answered from the stored undo before any
          // business check (spec §1.6), so the switch refuses only what would be new: whether it
          // is a replay is decided by the stored action, never by the claim, which expires first.
          const covering = key.keyId === null ? null : await killSwitchCovers(tx, orgId, key.keyId);
          let p;
          try {
            p = await proposeUndo(
              tx,
              principal,
              {
                actionId: id,
                idempotencyKey,
                summary,
                expiresAt: new Date(t.getTime() + UNDO_OFFER_MS),
                maxExpiresAt: new Date(t.getTime() + UNDO_OFFER_MS),
                dailyActionLimit,
                // The reverse of a delegated original comes from the API's registry, as on
                // `POST /v1/actions` (ADR-020 §3.1): without it every delegated type has no undo.
                registry: deps.registry ?? DEFAULT_REGISTRY,
              },
              t,
            );
          } catch (e) {
            // Under the switch a refusal is the switch, as on `POST /v1/actions`: nothing else is told.
            if (covering !== null && !(e instanceof KillSwitchActive))
              throw new KillSwitchActive(covering);
            throw e;
          }
          // A new undo under the switch: thrown, so the transaction rolls it back with its claim.
          if (p.created && covering !== null) throw new KillSwitchActive(covering);
          const [a] = await tx
            .select()
            .from(actions)
            .where(and(eq(actions.orgId, orgId), eq(actions.id, p.actionId)));
          if (a === undefined || a.undoesActionId === null)
            throw new Error("proposed undo not found");
          if (p.decision !== "REQUIRE_APPROVAL" && p.decision !== "DENY")
            throw new Error("an undo is never allowed without a person (ADR-020 §2.4)");
          const res: UndoActionResponse = {
            action_id: a.id,
            type: a.type,
            execution_mode: a.executionMode as UndoActionResponse["execution_mode"],
            snapshot_schema: a.snapshotSchema,
            snapshot_hash: a.snapshotHash,
            expires_at: a.expiresAt.toISOString(),
            policy: { version: a.policyVersion, decision: p.decision },
            undoes: a.undoesActionId,
          };
          // The claim keeps ids only, never the summary (no personal data in the stored answer).
          if (claimKey !== null && claim?.outcome === "new")
            await completeIdempotent(tx, orgId, claimKey, p.created ? 201 : 200, {
              action_id: a.id,
            });
          return { kind: "answer", body: res, created: p.created };
        });
      } catch (e) {
        // The scope only, never the reason (ADR-008 §2.5); nothing was written.
        if (e instanceof KillSwitchActive)
          return problemResponse(c, "kill_switch_active", { scope: e.scope });
        // `reason` is a member of `not_undoable` only (spec §1.7); the shared helper has no slot for it.
        if (e instanceof UndoRefused)
          return sendProblem(
            problem("not_undoable", { reason: e.reason, instance: new URL(c.req.url).pathname }),
          );
        if (databaseBusy(e)) return busyAnswer(c);
        if (!(e instanceof ActionError)) throw e;
        // Another agent's or org's action, or none: the generic 404, never `not_undoable`.
        if (e.code === "not_found") return notFound();
        // A person's role lowered between the route's check and `proposeUndo`'s (§6.3b).
        if (e.code === "forbidden")
          return problemResponse(c, "insufficient_role", { required_role: "approver" });
        if (e.code === "idempotency_conflict") return fail(c, "idempotency_key_mismatch");
        if (e.code === "undo_exists") return fail(c, "undo_exists");
        if (e.code === "target_busy") return fail(c, "target_busy");
        if (e.code === "policy_changed") return fail(c, "policy_changed");
        // The zero hold of a delegated undo (ADR-020 §3.1) meets the budget, as on `POST /v1/actions`.
        if (
          e.code === "budget_exceeded" ||
          e.code === "budget_blocked" ||
          e.code === "budget_unavailable"
        )
          return fail(c, e.code);
        if (e.code === "sandbox_type_unsupported") return fail(c, "sandbox_type_unsupported");
        if (e.code === "quota_exceeded") {
          // As `POST /v1/actions`: the database's clock decides the quota's day; an unreadable
          // reset time is a retryable 503, not a 500.
          let seconds: number;
          try {
            seconds = await secondsToQuotaReset(deps.db);
          } catch (cause) {
            deps.logger?.error("quota reset time unreadable", cause);
            return problemResponse(c, "service_unavailable", { detail: "try again later" });
          }
          return problemResponse(
            c,
            "quota_exceeded",
            { detail: "The daily action quota of this organization is used up." },
            { "Retry-After": String(seconds) },
          );
        }
        throw e;
      }
      if (out.kind === "problem") return fail(c, out.code);
      return c.json(out.body, out.created ? 201 : 200);
    },
  );
}

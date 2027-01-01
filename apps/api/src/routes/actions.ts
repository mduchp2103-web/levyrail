// Action control routes, write side (docs/lev-002/api-spec.md §2.1, §2.2, §2.5, §2.6).
import { ProposeGenericActionRequest } from "@levyrail/contracts/api";
import {
  CancelActionRequest,
  type CancelActionResponse,
  type CmsPost,
  type CmsReader,
  type CmsSiteRef,
  DecisionRequest,
  type DecisionResponse,
  OpenWorkflowRequest,
  type OpenWorkflowResponse,
  PROBLEM_CONTENT_TYPE,
  type ProblemCode,
  ProposeActionRequest,
  type ProposeActionResponse,
  normalizeText,
  parseAgentIdempotencyKey,
  problem,
  validationProblem,
} from "@levyrail/contracts";
import {
  ActionError,
  KillSwitchActive,
  type RoutePrincipal,
  type VerifiedApiKey,
  actions,
  cancelActionOutcome,
  cmsPostTarget,
  decideApprovalOutcome,
  type ProposedAction,
  commitProposal,
  openWorkflow,
  prepareProposal,
  readProposalDraft,
  memberRole,
  secondsToQuotaReset,
  users,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import type { Context, Hono } from "hono";
import { type Env, requireScope, requireScopeFor } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { requireRole } from "../auth/member-role.js";
import { problemResponse } from "../problems.js";
import { readCapped } from "../read-capped.js";
import { isGenericProposal, proposeDelegated } from "./delegated.js";
import { agentPrincipal } from "./agent-principal.js";
import { busyAnswer, databaseBusy } from "./database-busy.js";

/**
 * The role a person decides or cancels with (R7-12a): the stored role of the credential's user in
 * the credential's org, read now, as the approvals trigger reads it (0110 `check_approver_role`),
 * so the route refuses exactly whom the trigger would refuse, only earlier and as a 403. It is not
 * the key's own `role`, which reads a user without a person as a viewer (0109): that would refuse
 * deciders the database accepts. A missing or unknown role is a viewer (fails closed).
 */
async function decidingRole(deps: ApiDeps, orgId: string, userId: string): Promise<string> {
  const rows = await withOrgSnapshot(deps.db, orgId, (tx) =>
    tx.select({ role: users.role }).from(users).where(eq(users.id, userId)),
  );
  return memberRole(rows[0]?.role);
}

const MAX_BODY = 512 * 1024;
const MAX_OFFER_MS = 7 * 24 * 3_600_000;
/** ADR-005 §2.10: the default of `LEVYRAIL_FREE_DAILY_ACTIONS`. */
export const DEFAULT_DAILY_ACTIONS = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The one 404 body of the action routes (api-spec §3 "Generic 404"): no instance, no id, the
 * same for another tenant's id, another agent's id, an agency key and a nonexistent id.
 */
export const GENERIC_NOT_FOUND = problem("not_found", {
  detail: "The resource does not exist or is not visible to this key.",
});

export function notFound(): Response {
  return new Response(JSON.stringify(GENERIC_NOT_FOUND), {
    status: 404,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE },
  });
}

/** Thrown by the wrapped reader so a CMS failure is told apart from a database error. */
class CmsUnavailable extends Error {}
/**
 * This API has no CMS reader, so it cannot make a managed proposal at all (#237 item 2). Not an
 * outage: trying again cannot help, the delegated mode can.
 */
class ManagedNotAvailable extends Error {}
export const MANAGED_NOT_AVAILABLE_DETAIL =
  'Managed CMS proposals are not available yet; send execution_mode "delegated".';

function guardedReader(reader: CmsReader | undefined): CmsReader {
  return {
    async readPost(site: CmsSiteRef, postId: string): Promise<CmsPost> {
      if (reader === undefined) throw new ManagedNotAvailable("no CMS reader configured");
      try {
        return await reader.readPost(site, postId);
      } catch {
        throw new CmsUnavailable("the CMS read failed");
      }
    },
  };
}

const principalOf = (key: VerifiedApiKey): RoutePrincipal => ({
  orgId: key.orgId,
  ...(key.agentId !== undefined ? agentPrincipal(key, key.agentId) : {}),
  ...(key.userId !== undefined ? { userId: key.userId } : {}),
});

const iso = (d: Date) => d.toISOString();

const hasConstraint = (e: unknown, name: string): boolean => {
  for (let x: unknown = e; x instanceof Error; x = x.cause)
    if (x.message.includes(name)) return true;
  return false;
};

/**
 * The body as UTF-8 text, reading at most `limit` bytes: the stream is cancelled as soon as it
 * goes over, so a rejected request never sits in memory whole (Codex, #91). Null when too large.
 */
export async function readBounded(req: Request, limit: number): Promise<string | null> {
  if (req.body === null) return "";
  const all = await readCapped(req.body, limit);
  return all === null ? null : new TextDecoder().decode(all);
}

/** The JSON body under the size limit, with its text; a Response on failure. */
export async function readJson(
  c: Context<Env>,
  emptyAs?: unknown,
): Promise<{ readonly text: string; readonly json: unknown } | Response> {
  const declared = Number(c.req.header("Content-Length") ?? "0");
  if (declared > MAX_BODY)
    return problemResponse(c, "validation_failed", { detail: "body too large" });
  const text = await readBounded(c.req.raw, MAX_BODY);
  if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
  let json: unknown = emptyAs;
  if (text.trim() !== "" || emptyAs === undefined) {
    try {
      json = JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
  }
  return { text, json };
}

/** A parsed body checked against a strict schema; a Response on failure. */
export function checkBody<T>(schema: z.ZodType<T>, json: unknown): T | Response {
  const r = schema.safeParse(json);
  if (!r.success) {
    const p = validationProblem(r.error);
    return new Response(JSON.stringify(p), {
      status: p.status,
      headers: { "Content-Type": PROBLEM_CONTENT_TYPE },
    });
  }
  return r.data;
}

/** JSON body under the size limit, parsed with a strict schema; a Response on failure. */
export async function parseBody<T>(
  c: Context<Env>,
  schema: z.ZodType<T>,
  emptyAs?: unknown,
): Promise<T | Response> {
  const raw = await readJson(c, emptyAs);
  return raw instanceof Response ? raw : checkBody(schema, raw.json);
}

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

/** A wait or an order the database ended (F14-9): the route answers `busyAnswer`. */
const orBusy = (e: unknown): { outcome: "busy" } => {
  if (databaseBusy(e)) return { outcome: "busy" };
  throw e;
};

export function registerActionWriteRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const dailyActionLimit = deps.dailyActionLimit ?? DEFAULT_DAILY_ACTIONS;
  if (!Number.isInteger(dailyActionLimit) || dailyActionLimit < 0 || dailyActionLimit > 1_000_000) {
    throw new RangeError("dailyActionLimit must be an integer from 0 to 1 000 000");
  }

  // 2.1 Open a workflow (agent key, workflows:write, Idempotency-Key required).
  app.post("/v1/workflows", requireScope(deps, "workflows:write"), async (c) => {
    const key = c.get("auth");
    if (key.agentId === undefined) return fail(c, "wrong_principal_kind", "needs an agent key");
    const body = await parseBody(c, OpenWorkflowRequest);
    if (body instanceof Response) return body;
    const idem = parseAgentIdempotencyKey(c.req.header("Idempotency-Key"));
    if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
    const agentId = key.agentId;
    try {
      const w = await withOrg(deps.db, key.orgId, (tx) =>
        openWorkflow(
          tx,
          agentPrincipal(key, agentId),
          { idempotencyKey: idem.key, siteId: body.site_id },
          now(),
        ),
      );
      const out: OpenWorkflowResponse = {
        workflow_id: w.workflowId,
        site_id: w.siteId,
        post_id: w.postId,
      };
      return c.json(out, w.created ? 201 : 200);
    } catch (e) {
      if (!(e instanceof ActionError)) throw e;
      if (e.code === "not_found") return notFound();
      if (e.code === "idempotency_conflict") return fail(c, "idempotency_key_mismatch");
      if (e.code === "no_draft_available") return fail(c, "no_draft_available");
      if (e.code === "sandbox_type_unsupported") return fail(c, "sandbox_type_unsupported");
      throw e;
    }
  });

  // 2.2 Propose cms.publish_post (agent key, actions:write, Idempotency-Key required).
  app.post("/v1/actions", requireScope(deps, "actions:write"), async (c) => {
    const key = c.get("auth");
    if (key.agentId === undefined) return fail(c, "wrong_principal_kind", "needs an agent key");
    const raw = await readJson(c);
    if (raw instanceof Response) return raw;
    // A delegated, generic proposal has no `workflow_id` (it has no draft, ADR-006 §2.7).
    if (isGenericProposal(raw.json)) {
      const generic = checkBody(ProposeGenericActionRequest, raw.json);
      if (generic instanceof Response) return generic;
      // ADR-012 §6: off by default. Refused with the shape errors, before a replay, and never
      // dropped in silence: the caller would take the facts for recorded.
      if (generic.vat !== undefined && deps.vatInfo !== true)
        return problemResponse(c, "validation_failed", {
          errors: [{ path: "$.vat", message: "VAT information is not available" }],
        });
      return proposeDelegated(c, deps, generic, raw.text, {
        now: now(),
        dailyActionLimit,
        sandboxBudgetLimitMicros: deps.sandboxBudgetLimitMicros,
      });
    }
    const body = checkBody(ProposeActionRequest, raw.json);
    if (body instanceof Response) return body;
    const idem = parseAgentIdempotencyKey(c.req.header("Idempotency-Key"));
    if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
    const agentId = key.agentId;
    const t = now();
    try {
      const principal = agentPrincipal(key, agentId);
      // `refuseUnderKillSwitch: true` is passed at each call below (ADR-008 §2.5: a switch on the
      // org, the key or the system refuses a new proposal at once; guard of #576 reads the calls).
      const input = {
        idempotencyKey: idem.key,
        workflowId: body.workflow_id,
        title: body.title,
        content: body.content,
        expiresAt: new Date(body.expires_at),
        maxExpiresAt: new Date(t.getTime() + MAX_OFFER_MS),
        dailyActionLimit,
        // The key of the credential, never the body; null for a session, which has no key (and
        // cannot reach this route today, as it has no agent) (issue #453).
        apiKeyId: key.keyId,
      };
      /** The answer for an action of this org, built in the transaction that made or found it. */
      const answer = async (
        tx: Parameters<Parameters<typeof withOrg>[2]>[0],
        p: ProposedAction,
      ) => {
        const [a] = await tx
          .select()
          .from(actions)
          .where(and(eq(actions.orgId, key.orgId), eq(actions.id, p.actionId)));
        const target = a === undefined ? null : cmsPostTarget(a);
        if (a === undefined || target === null) throw new Error("proposed action not found");
        const res: ProposeActionResponse = {
          action_id: a.id,
          workflow_id: target.workflowId,
          type: "cms.publish_post",
          site_id: target.siteId,
          post_id: target.postId,
          snapshot_schema: a.snapshotSchema,
          snapshot_hash: a.snapshotHash,
          expires_at: iso(a.expiresAt),
          policy: { version: a.policyVersion, decision: p.decision },
        };
        return { res, created: p.created };
      };
      // The CMS read is an HTTPS request to the customer's site: it is made between two short
      // transactions, never inside one (#323, docs/lev-008/spec-propose-cms-read.md), so a slow
      // site holds no connection of the pool shared by every tenant and no quota lock.
      const prepared = await withOrg(deps.db, key.orgId, async (tx) => {
        const r = await prepareProposal(
          tx,
          principal,
          { ...input, refuseUnderKillSwitch: true },
          t,
        );
        return r.kind === "replay" ? { done: await answer(tx, r.proposed) } : { ready: r };
      });
      const out =
        "done" in prepared
          ? prepared.done
          : await (async () => {
              const draft = await readProposalDraft(guardedReader(deps.cmsReader), prepared.ready);
              return withOrg(deps.db, key.orgId, async (tx) =>
                answer(
                  tx,
                  await commitProposal(
                    tx,
                    principal,
                    { ...input, refuseUnderKillSwitch: true },
                    t,
                    prepared.ready,
                    draft,
                  ),
                ),
              );
            })();
      return c.json(out.res, out.created ? 201 : 200);
    } catch (e) {
      if (e instanceof CmsUnavailable) return fail(c, "cms_unavailable");
      if (e instanceof ManagedNotAvailable)
        return fail(c, "execution_mode_not_allowed", MANAGED_NOT_AVAILABLE_DETAIL);
      // The scope only, never the reason (ADR-008 §2.5); nothing was written.
      if (e instanceof KillSwitchActive)
        return problemResponse(c, "kill_switch_active", { scope: e.scope });
      if (hasConstraint(e, "actions_one_open_per_post")) return fail(c, "action_already_open");
      if (databaseBusy(e)) return busyAnswer(c);
      if (!(e instanceof ActionError)) throw e;
      if (e.code === "not_found" || e.code === "forbidden") return notFound();
      if (e.code === "idempotency_conflict") return fail(c, "idempotency_key_mismatch");
      if (e.code === "expired") return fail(c, "invalid_expiry");
      if (e.code === "draft_not_editable") return fail(c, "draft_not_editable");
      if (e.code === "policy_changed") return fail(c, "policy_changed");
      if (e.code === "sandbox_type_unsupported") return fail(c, "sandbox_type_unsupported");
      if (e.code === "quota_exceeded") {
        // Nothing was written (the transaction rolled back). Retry-After is asked from the
        // database, whose clock decides the quota's day: an API clock that runs ahead across
        // midnight would otherwise tell a client to wait a whole day for a quota that resets now.
        // If that read fails the answer is a retryable 503, not a 500: the quota is still full.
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
  });

  // 2.5 Cancel before dispatch (agent key: actions:write, own actions; human key: approvals:decide).
  app.post(
    "/v1/actions/:id/cancel",
    requireScopeFor(deps, (k) =>
      k.agentId !== undefined
        ? "actions:write"
        : k.userId !== undefined
          ? "approvals:decide"
          : null,
    ),
    async (c) => {
      const key = c.get("auth");
      // ADR-017 §2.2: a person cancels as an `approver`, read before the body (spec §6.3b;
      // R7-12a). An agent key holds no role and cancels its own actions as before.
      if (key.userId !== undefined) {
        const role = await decidingRole(deps, key.orgId, key.userId);
        const roleRefused = requireRole(c, role, "approver");
        if (roleRefused !== null) return roleRefused;
      }
      const id = c.req.param("id");
      const body = await parseBody(c, CancelActionRequest, {});
      if (body instanceof Response) return body;
      if (!UUID.test(id)) return notFound();
      const r = await withOrg(deps.db, key.orgId, (tx) =>
        cancelActionOutcome(
          tx,
          principalOf(key),
          id,
          now(),
          // After NFC, as the contract counts it (spec §4.7).
          body.reason == null ? null : normalizeText(body.reason),
        ),
      ).catch(orBusy);
      if (r.outcome === "busy") return busyAnswer(c);
      if (r.outcome === "not_found") return notFound();
      if (r.outcome === "too_late") return fail(c, "too_late", `the action is ${r.state}`);
      const out: CancelActionResponse = {
        action_id: id,
        authorization_status: "CANCELLED",
        cancelled_at: iso(r.cancelledAt),
      };
      return c.json(out, 200);
    },
  );

  // 2.6 Decide (human key, approvals:decide).
  app.post(
    "/v1/approvals/:action_id/decision",
    requireScope(deps, "approvals:decide"),
    async (c) => {
      const key = c.get("auth");
      if (key.userId === undefined) return fail(c, "wrong_principal_kind", "needs a human key");
      // ADR-017 §2.2: deciding needs `approver`, read before the body (spec §6.3b; R7-12a).
      const roleRefused = requireRole(
        c,
        await decidingRole(deps, key.orgId, key.userId),
        "approver",
      );
      if (roleRefused !== null) return roleRefused;
      const id = c.req.param("action_id");
      const body = await parseBody(c, DecisionRequest);
      if (body instanceof Response) return body;
      if (!UUID.test(id)) return notFound();
      const userId = key.userId;
      // The expiry, if any, commits with this transaction before the 409 is sent.
      const r = await withOrg(deps.db, key.orgId, (tx) =>
        decideApprovalOutcome(
          tx,
          { orgId: key.orgId, userId },
          id,
          { decision: body.decision, snapshotHash: body.snapshot_hash },
          now(),
        ),
      ).catch(orBusy);
      if (r.outcome === "busy") return busyAnswer(c);
      if (r.outcome === "not_found") return notFound();
      // A role lowered after the read above meets the approvals trigger: the same 403.
      if (r.outcome === "role_refused")
        return problemResponse(c, "insufficient_role", { required_role: "approver" });
      if (r.outcome === "expired") return fail(c, "action_expired");
      if (r.outcome === "mismatch") return fail(c, "snapshot_mismatch");
      if (!("approval" in r)) return fail(c, "not_pending");
      const a = r.approval;
      const out: DecisionResponse = {
        action_id: a.actionId,
        decision: a.decision,
        snapshot_hash: a.snapshotHash,
        approver: { user_id: a.approverUserId, display_name: a.approverName },
        decided_at: iso(a.decidedAt),
      };
      return c.json(out, r.outcome === "recorded" ? 201 : 200);
    },
  );
}

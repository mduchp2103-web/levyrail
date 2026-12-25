// LEV-012 A5d (docs/api-spec-v1.md §4.7; ADR-007 §2.4): `POST /v1/actions/{id}/resolution`.
// A person of the action's own org settles an UNKNOWN execution. The event trigger of the actions
// table decides what is allowed (actor a user of the org, source `operator`, the reason, a
// non-blank note, `confirmed_executed` for a delegated action only); this route reads the
// credential, serialises on the action and maps the answer. It never touches the cost.
import { type ProblemCode, normalizeText } from "@levyrail/contracts";
import { ResolveUnknownRequest, type ResolveUnknownResponse } from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  findOwnedAction,
  lockAction,
  transition,
  withOrg,
} from "@levyrail/db";
import { and, desc, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import { credentialRole } from "../auth/credential-role.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TARGET = { confirmed_not_written: "FAILED", confirmed_executed: "SUCCEEDED" } as const;

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

export function registerResolutionRoute(app: Hono<Env>, deps: ApiDeps): void {
  const now = deps.now ?? (() => new Date());
  app.post("/v1/actions/:id/resolution", requireScope(deps, "approvals:decide"), async (c) => {
    const key = c.get("auth");
    if (key.userId === undefined) return fail(c, "wrong_principal_kind", "needs a human key");
    const userId = key.userId;
    // ADR-017 §2.2: needs `admin`, read before the body (spec §6.3b).
    const refused = requireRole(c, await credentialRole(deps, key), "admin");
    if (refused !== null) return refused;
    const id = c.req.param("id");
    const body = await parseBody(c, ResolveUnknownRequest);
    if (body instanceof Response) return body;
    if (!UUID.test(id)) return notFound();
    const to = TARGET[body.resolution];
    // The stored text is the normalised one, as the contract counts it (spec §4.7).
    const note = normalizeText(body.note);
    const out = await withOrg(deps.db, key.orgId, async (tx) => {
      const owned = await findOwnedAction(tx, { orgId: key.orgId, userId }, id);
      if (owned === undefined) return "not_found" as const;
      if (body.resolution === "confirmed_executed" && owned.executionMode !== "delegated")
        return "delegated_only" as const;
      // One writer at a time: the status below is the one the event is checked against.
      await lockAction(tx, id);
      const [state] = await tx
        .select({ status: actions.executionStatus })
        .from(actions)
        .where(and(eq(actions.orgId, key.orgId), eq(actions.id, id)));
      if (state?.status === "UNKNOWN") {
        await transition(
          tx,
          key.orgId,
          id,
          "execution",
          "UNKNOWN",
          to,
          { kind: "user", id: userId },
          "operator",
          now(),
          body.resolution,
          // `confirmed_not_written` needs stored evidence too (migration 0014): the person's word.
          body.resolution === "confirmed_not_written" ? { note, evidence: note } : { note },
        );
        return to;
      }
      // Settled already: the same resolution is the stored answer, the other one is 409.
      const [last] = await tx
        .select({ reason: actionEvents.reason, toStatus: actionEvents.toStatus })
        .from(actionEvents)
        .where(
          and(
            eq(actionEvents.orgId, key.orgId),
            eq(actionEvents.actionId, id),
            eq(actionEvents.axis, "execution"),
            eq(actionEvents.fromStatus, "UNKNOWN"),
            eq(actionEvents.source, "operator"),
          ),
        )
        .orderBy(desc(actionEvents.seq))
        .limit(1);
      return last?.reason === body.resolution ? to : ("not_unknown" as const);
    });
    if (out === "not_found") return notFound();
    if (out === "delegated_only") return fail(c, "validation_failed", "delegated only");
    if (out === "not_unknown") return fail(c, "not_unknown");
    const res: ResolveUnknownResponse = {
      action_id: id,
      execution_status: out,
      evidence_level: "self_reported",
    };
    return c.json(res, 200);
  });
}

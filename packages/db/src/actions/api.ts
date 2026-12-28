import { and, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionEvents, actions, approvals, users } from "../schema.js";
import { cancelAction, decideApproval, type Decision } from "./decide.js";
import { sqlStateOf } from "../receipt-signer.js";
import { ActionError } from "./errors.js";
import type { UserPrincipal } from "./principals.js";
import { lockAction } from "./transitions.js";

/**
 * Helpers for the HTTP routes (docs/lev-002/api-spec.md §1.4–§2.6). They return typed outcomes
 * instead of throwing, so that a state change made on the way (an expiry) commits with the
 * caller's `withOrg` transaction, and they replay an existing decision or cancellation first.
 * Every lookup uses exact org equality (never only RLS visibility, which shows an agency its
 * client orgs) and, for agent principals, the agent that proposed the action.
 */

/** Who calls, from the API key. Exactly one of agentId / userId for action routes. */
export interface RoutePrincipal {
  readonly orgId: string;
  readonly agentId?: string;
  readonly userId?: string;
  /** Agent keys: the key is a sandbox key (ADR-014 §2.1); absent means a real key. */
  readonly sandbox?: boolean;
}

/**
 * The action row if this principal may see it (§1.4), else undefined. An agent key sees only the
 * actions of its own kind (ADR-014 §2.3): a sandbox action does not exist for a real key, nor a
 * real one for a sandbox key. A person (no `agentId`) sees both.
 */
export async function findOwnedAction(db: Db, principal: RoutePrincipal, actionId: string) {
  const conditions = [eq(actions.orgId, principal.orgId), eq(actions.id, actionId)];
  if (principal.agentId !== undefined) {
    conditions.push(eq(actions.agentId, principal.agentId));
    conditions.push(eq(actions.sandbox, principal.sandbox === true));
  }
  const [a] = await db
    .select()
    .from(actions)
    .where(and(...conditions));
  return a;
}

export interface RecordedDecision {
  readonly actionId: string;
  readonly decision: "approve" | "reject";
  readonly snapshotHash: string;
  readonly approverUserId: string;
  readonly approverName: string;
  readonly decidedAt: Date;
}

export type DecisionOutcome =
  | { readonly outcome: "recorded" | "replayed"; readonly approval: RecordedDecision }
  | {
      readonly outcome: "expired" | "mismatch" | "not_pending" | "not_found" | "role_refused";
    };

/**
 * R7-12a: the approvals trigger (0110) refuses a decider whose role is not `owner`, `admin` or
 * `approver`, with 42501 and this text. Only that refusal is `role_refused`; any other 42501 is
 * thrown as before.
 */
function isRoleRefusal(e: unknown): boolean {
  if (sqlStateOf(e) !== "42501") return false;
  for (let x: unknown = e; x instanceof Error; x = x.cause)
    if (x.message.includes("the approver's role may not decide")) return true;
  return false;
}

async function existingDecision(db: Db, actionId: string): Promise<RecordedDecision | undefined> {
  const [r] = await db
    .select({ a: approvals, name: users.displayName })
    .from(approvals)
    .innerJoin(users, eq(users.id, approvals.approverUserId))
    .where(eq(approvals.actionId, actionId));
  if (r === undefined) return undefined;
  return {
    actionId: r.a.actionId,
    decision: r.a.decision === "reject" ? "reject" : "approve",
    snapshotHash: r.a.snapshotHash,
    approverUserId: r.a.approverUserId,
    approverName: r.name,
    decidedAt: r.a.decidedAt,
  };
}

const sameDecision = (r: RecordedDecision, principal: UserPrincipal, d: Decision) =>
  r.approverUserId === principal.userId &&
  r.decision === d.decision &&
  r.snapshotHash === d.snapshotHash;

/**
 * §2.6: existing approval first (same user, decision and hash → replay; otherwise not_pending),
 * then `decideApproval`. An expired offer is committed as EXPIRED (inside the caller's
 * transaction) and returned as `expired`. A concurrent identical decision that lost the race
 * answers as a replay: one approval row, one set of events.
 */
export async function decideApprovalOutcome(
  db: Db,
  principal: UserPrincipal,
  actionId: string,
  d: Decision,
  now: Date,
): Promise<DecisionOutcome> {
  if ((await findOwnedAction(db, principal, actionId)) === undefined)
    return { outcome: "not_found" };
  const replay = async (): Promise<DecisionOutcome | undefined> => {
    const r = await existingDecision(db, actionId);
    if (r === undefined) return undefined;
    return sameDecision(r, principal, d)
      ? { outcome: "replayed", approval: r }
      : { outcome: "not_pending" };
  };
  const before = await replay();
  if (before !== undefined) return before;
  try {
    await decideApproval(db, principal, actionId, d, now);
  } catch (e) {
    if (e instanceof ActionError) {
      if (e.code === "expired") return { outcome: "expired" };
      if (e.code === "snapshot_mismatch") return { outcome: "mismatch" };
      if (e.code === "not_found") return { outcome: "not_found" };
    }
    // R7-12a: a role lowered after the route read it meets the trigger. Nothing was written.
    if (isRoleRefusal(e)) return { outcome: "role_refused" };
    // not_pending, a unique violation or the approval trigger: another decision got there first.
    // An error outside a savepoint (a lock not given in time) has ended this transaction too: the read
    // then fails with 25P02, which would hide it, so the first error is the one thrown (F14-9).
    const after = await replay().catch((again: unknown) => {
      throw sqlStateOf(again) === "25P02" ? e : again;
    });
    if (after !== undefined) return after;
    if (e instanceof ActionError && e.code === "not_pending") return { outcome: "not_pending" };
    throw e;
  }
  const r = await existingDecision(db, actionId);
  if (r === undefined) throw new Error("decision recorded but not found");
  return { outcome: "recorded", approval: r };
}

export type CancelOutcome =
  | { readonly outcome: "cancelled" | "replayed"; readonly cancelledAt: Date }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "too_late"; readonly state: string };

/**
 * §2.5 in one transaction: lock the action, look it up with the ownership predicates, replay an
 * existing CANCELLED from its event, else cancel before the dispatch claim. Concurrent cancels
 * serialise on the action lock: one appends the event, the other replays it.
 */
export async function cancelActionOutcome(
  db: Db,
  principal: RoutePrincipal,
  actionId: string,
  now: Date,
  reason: string | null,
): Promise<CancelOutcome> {
  return db.transaction(async (tx) => {
    await lockAction(tx, actionId);
    const a = await findOwnedAction(tx, principal, actionId);
    if (a === undefined) return { outcome: "not_found" } as const;
    if (a.authorizationStatus === "CANCELLED") {
      const [ev] = await tx
        .select({ at: actionEvents.occurredAt })
        .from(actionEvents)
        .where(
          and(
            eq(actionEvents.actionId, actionId),
            eq(actionEvents.axis, "authorization"),
            eq(actionEvents.toStatus, "CANCELLED"),
          ),
        );
      if (ev === undefined) throw new Error("CANCELLED without its event");
      return { outcome: "replayed", cancelledAt: ev.at } as const;
    }
    try {
      await cancelAction(tx, principal, actionId, now, reason);
    } catch (e) {
      if (e instanceof ActionError && e.code === "too_late")
        return {
          outcome: "too_late",
          state: `${a.authorizationStatus}/${a.executionStatus}`,
        } as const;
      throw e;
    }
    return { outcome: "cancelled", cancelledAt: now } as const;
  });
}

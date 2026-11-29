/**
 * In-memory stand-in for the API, typed by the same interfaces as the real client
 * (`LevyrailApi` from the generated OpenAPI types, `PlannedApi` from planned.ts). For tests and
 * local development only: nothing in the production entry point imports this file.
 *
 * It answers like the server where the dashboard depends on it: tenant scope comes from the
 * signed-in session, another org's id is the generic 404 (hard rule 2), and a decision is bound
 * to the snapshot hash (hard rule 4).
 */
import { ApiProblem } from "./api.js";
import type { ActionReceipt, ActionStatus, LevyrailApi } from "./levyrail-api.js";
import type { ActionList, PlannedApi, Session } from "./planned.js";

export interface FakeAction {
  status: ActionStatus;
  readonly receipt?: ActionReceipt;
}
export interface FakeOrg {
  readonly session: Session;
  readonly actions: FakeAction[];
}
export interface FakeApi extends LevyrailApi, PlannedApi {
  /** Stands in for the session cookie: the org id of the signed-in user, or null. */
  signInAs(orgId: string | null): void;
  /** The content or target changed on the server before dispatch: the action is INVALIDATED. */
  invalidate(actionId: string): void;
}

const problem = (status: number, code: string) => new ApiProblem({ status, code });

export function createFakeApi(orgs: readonly FakeOrg[]): FakeApi {
  let current: FakeOrg | null = null;
  const org = (): FakeOrg => {
    if (current === null) throw problem(401, "unauthorized");
    return current;
  };
  const find = (id: string): FakeAction => {
    const action = org().actions.find((a) => a.status.action_id === id);
    if (action === undefined) throw problem(404, "not_found");
    return action;
  };
  const setAuthorization = (action: FakeAction, authorization: string) => {
    action.status = { ...action.status, status: { ...action.status.status, authorization } };
  };
  return {
    signInAs(orgId) {
      current = orgId === null ? null : (orgs.find((o) => o.session.org.id === orgId) ?? null);
    },
    invalidate(actionId) {
      for (const o of orgs)
        for (const a of o.actions)
          if (a.status.action_id === actionId) setAuthorization(a, "INVALIDATED");
    },
    getSession: () => Promise.resolve().then(() => org().session),
    deleteSession: () =>
      Promise.resolve().then(() => {
        org();
        current = null;
      }),
    listActions: (query = {}) =>
      Promise.resolve().then((): ActionList => {
        const all = org().actions.map((a) => a.status);
        const matching = all.filter(
          (s) =>
            (query.authorization_status ?? s.status.authorization) === s.status.authorization &&
            (query.execution_status ?? s.status.execution) === s.status.execution &&
            (query.verification_status ?? s.status.verification) === s.status.verification &&
            (query.type ?? s.type) === s.type,
        );
        const start = query.cursor === undefined ? 0 : Number(query.cursor);
        const end = start + (query.limit ?? 25);
        return {
          data: matching.slice(start, end),
          next_cursor: end < matching.length ? String(end) : null,
        };
      }),
    getAction: (id) => Promise.resolve().then(() => find(id).status),
    getActionReceipt: (id) =>
      Promise.resolve().then(() => {
        const { receipt } = find(id);
        if (receipt === undefined) throw problem(404, "not_found");
        return receipt;
      }),
    decideApproval: (actionId, body) =>
      Promise.resolve().then(() => {
        const action = find(actionId);
        const decided = body.decision === "approve" ? "AUTHORIZED" : "REJECTED";
        const now = action.status.status.authorization;
        if (now !== "PENDING" && now !== decided) throw problem(409, "not_pending");
        if (body.snapshot_hash !== action.status.snapshot_hash)
          throw problem(409, "snapshot_mismatch");
        setAuthorization(action, decided);
        const { id, display_name } = org().session.user;
        return {
          action_id: actionId,
          decision: body.decision,
          snapshot_hash: body.snapshot_hash,
          approver: { user_id: id, display_name },
          decided_at: "2026-12-01T00:00:00Z",
        };
      }),
    cancelAction: (id) =>
      Promise.resolve().then(() => {
        const action = find(id);
        const now = action.status.status.authorization;
        if (now !== "PENDING" && now !== "AUTHORIZED" && now !== "CANCELLED")
          throw problem(409, "too_late");
        setAuthorization(action, "CANCELLED");
        return {
          action_id: id,
          authorization_status: "CANCELLED" as const,
          cancelled_at: "2026-12-01T00:00:00Z",
        };
      }),
  };
}

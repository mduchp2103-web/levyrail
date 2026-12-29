/**
 * In-memory stand-in for the API, typed by the same interfaces as the real client
 * (`LevyrailApi` from the generated OpenAPI types, `PlannedApi` from planned.ts). For tests and
 * local development only: nothing in the production entry point imports this file.
 *
 * Screen tests are written against it, so it follows the server where a screen depends on it:
 * tenant scope from the signed-in session and the generic 404 (hard rule 2); the order of checks
 * of a decision (packages/db/src/actions/api.ts, decide.ts: approval record, not pending,
 * expired, snapshot hash) and of a cancel (transitions.ts: only before dispatch); the three axes
 * and `closed_at` moving together. One user per org. An action whose status carries
 * `execution_mode: "delegated"` is not queued by an approval; other effects of the mode
 * (token, report) are not modelled. A resolution follows api-spec §4.7: only an UNKNOWN, a note
 * that passes the note rule, `confirmed_executed` for delegated actions only, the same one again
 * answers the same, the other one is 409; the evidence is `self_reported` and the cost is not
 * touched.
 */
import { ApiProblem } from "./api.js";
import type { ActionReceipt, ActionStatus, DecisionResponse, LevyrailApi } from "./levyrail-api.js";
import type { ActionList, PlannedApi, Session, StatusAdditions } from "./planned.js";
import { checkNote, type ResolutionApi } from "./resolution.js";

export interface FakeAction {
  status: ActionStatus;
  /** Parts of the receipt the status does not carry; defaults are what a new action has. */
  readonly content?: unknown;
  readonly draftVersion?: string;
  /**
   * For an action without site and post: what its adapter names as the target, if anything. For a
   * site's post: the site's public host, if the receipt names one.
   */
  readonly target?: { readonly host?: string; readonly url?: string };
  readonly cost?: ActionReceipt["cost"];
  readonly results?: ActionReceipt["verification"]["results"];
  readonly events?: ActionReceipt["events"];
  /** The recorded decision, if a person decided (absent for a policy decision). */
  approval?: DecisionResponse;
  /** What a person settled an UNKNOWN with (api-spec §4.7); the note as the server stores it. */
  resolved?: { resolution: "confirmed_not_written" | "confirmed_executed"; note: string };
}
/** Actions are listed newest first, the order the server answers in (api-spec §1.9). */
export interface FakeOrg {
  readonly session: Session;
  readonly actions: FakeAction[];
}
export interface FakeApi extends LevyrailApi, PlannedApi, ResolutionApi {
  /** Stands in for the session cookie: the org id of the signed-in user, or null. */
  signInAs(orgId: string | null): void;
  /**
   * The content or target changed on the server (hard rule 4). Like the server, this only
   * invalidates an action that has not been dispatched; it answers whether it did.
   */
  invalidate(actionId: string): boolean;
}

const AXES = {
  authorization_status: [
    "PENDING",
    "AUTHORIZED",
    "DENIED",
    "REJECTED",
    "EXPIRED",
    "CANCELLED",
    "INVALIDATED",
  ],
  execution_status: ["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"],
  verification_status: ["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"],
} as const;
const NO_FEE: ActionReceipt["cost"] = {
  currency: "USD",
  lines: [
    {
      kind: "publish",
      operation_id: null,
      cost_status: "NOT_APPLICABLE",
      amount: { state: "not_applicable", note: "no per-post fee" },
    },
  ],
  total: { state: "known", amount_micros: "0" },
};

const problem = (status: number, code: string) => new ApiProblem({ status, code });
const delegated = (a: FakeAction) => (a.status as StatusAdditions).execution_mode === "delegated";

/**
 * The policy that let a fake action reach its state, as the receipt contract allows it (#1290
 * nit): an AUTHORIZED or DENIED action without a person's decision was decided by a rule of a
 * policy version; anything else was left to a person by a workspace without a policy version.
 */
function fakePolicy(a: FakeAction): ActionReceipt["policy"] {
  const auth = a.status.status.authorization;
  if (a.approval === undefined && (auth === "AUTHORIZED" || auth === "DENIED"))
    return {
      version: 1,
      decision: auth === "AUTHORIZED" ? "ALLOW" : "DENY",
      matched_rules: [auth === "AUTHORIZED" ? "fake-allow" : "fake-deny"],
      document_hash: "0".repeat(64),
    };
  return {
    version: null,
    decision: "REQUIRE_APPROVAL",
    matched_rules: [],
    document_hash: null,
    reason: "no_policy",
  };
}

export function createFakeApi(
  seed: readonly FakeOrg[],
  { now = () => new Date("2026-12-01T00:00:00Z") }: { now?: () => Date } = {},
): FakeApi {
  const orgs = structuredClone(seed);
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
  const set = (
    action: FakeAction,
    authorization: ActionStatus["status"]["authorization"],
    execution: ActionStatus["status"]["execution"],
    closed: boolean,
  ) => {
    const { status } = action;
    action.status = {
      ...status,
      status: { ...status.status, authorization, execution },
      closed_at: closed ? now().toISOString() : status.closed_at,
    };
  };
  /** CANCELLED or INVALIDATED is possible only while nothing was dispatched (transitions.ts). */
  const stopBeforeDispatch = (action: FakeAction, to: "CANCELLED" | "INVALIDATED"): boolean => {
    const { authorization, execution } = action.status.status;
    if (authorization !== "PENDING" && authorization !== "AUTHORIZED") return false;
    if (execution !== "NOT_STARTED" && execution !== "QUEUED") return false;
    set(action, to, "NOT_STARTED", true);
    return true;
  };
  const later = <T>(answer: () => T): Promise<T> => Promise.resolve().then(answer);

  return {
    signInAs(orgId) {
      current = orgId === null ? null : (orgs.find((o) => o.session.org.id === orgId) ?? null);
    },
    invalidate(actionId) {
      const action = orgs.flatMap((o) => o.actions).find((a) => a.status.action_id === actionId);
      if (action === undefined) throw new Error(`fake: no action ${actionId}`);
      return stopBeforeDispatch(action, "INVALIDATED");
    },
    getSession: () => later(() => org().session),
    // api-spec §6.3: no session cookie is 401; the dashboard treats both answers as signed out.
    deleteSession: () =>
      later(() => {
        org();
        current = null;
      }),
    listActions: (query = {}) =>
      later((): ActionList => {
        const all = org().actions.map((a) => a.status);
        const { limit = 25, cursor = "0" } = query;
        const bad =
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 100 ||
          !/^[0-9]+$/.test(cursor) ||
          (["authorization_status", "execution_status", "verification_status"] as const).some(
            (k) => query[k] !== undefined && !(AXES[k] as readonly string[]).includes(query[k]),
          );
        const mode = query.execution_mode;
        if (bad || (mode !== undefined && mode !== "managed" && mode !== "delegated"))
          throw problem(400, "validation_failed");
        const matching = all.filter(
          (s) =>
            (query.authorization_status ?? s.status.authorization) === s.status.authorization &&
            (query.execution_status ?? s.status.execution) === s.status.execution &&
            (query.verification_status ?? s.status.verification) === s.status.verification &&
            (query.type ?? s.type) === s.type &&
            (query.execution_mode === undefined ||
              // A status without the field is a managed action (ADR-007 §2.1: existing rows).
              query.execution_mode === ((s as StatusAdditions).execution_mode ?? "managed")),
        );
        const end = Number(cursor) + limit;
        return {
          data: matching.slice(Number(cursor), end),
          next_cursor: end < matching.length ? String(end) : null,
        };
      }),
    getAction: (id) => later(() => find(id).status),
    getActionReceipt: (id) =>
      later((): ActionReceipt => {
        const a = find(id);
        const s = a.status;
        // A site and a post make a CMS action; anything else is a generic one.
        const cms = s.site_id !== null && s.post_id !== null;
        return {
          schema: "levyrail.receipt.v1",
          receipt_id: `rcpt_${s.action_id}`, // as the contract names it (receipt.ts)
          action_id: s.action_id,
          workflow_id: s.workflow_id,
          type: s.type,
          execution_mode: s.execution_mode,
          sandbox: s.sandbox,
          evidence_level: s.evidence_level,
          policy: fakePolicy(a),
          target:
            cms && s.site_id !== null && s.post_id !== null
              ? {
                  kind: "cms_post",
                  // A site's public host, when the sample names one (R10-F2).
                  ...(a.target?.host === undefined ? {} : { host: a.target.host }),
                  site_id: s.site_id,
                  post_id: s.post_id,
                  draft_version: a.draftVersion ?? "1",
                }
              : { kind: "generic", ...a.target },
          snapshot: {
            // A CMS action keeps `levyrail.cms_publish.v1`, a generic one is `levyrail.action.v1`
            // (ADR-006 §2.8).
            schema: cms ? "levyrail.cms_publish.v1" : "levyrail.action.v1",
            hash: s.snapshot_hash,
            content: a.content ?? null,
          },
          authorization: {
            status: s.status.authorization,
            expires_at: s.expires_at,
            approval: a.approval ?? null,
          },
          execution: {
            status: s.status.execution,
            closed_at: s.closed_at,
            reconciliation_pending: false,
            manual_check_required: s.status.execution === "UNKNOWN",
            attempts: [],
            report: null,
            token: null,
          },
          verification: {
            status: s.status.verification,
            planned_checks: [],
            results: a.results ?? [],
          },
          cost: a.cost ?? NO_FEE,
          events: a.events ?? [],
        };
      }),
    decideApproval: (actionId, body) =>
      later(() => {
        const action = find(actionId);
        const user = org().session.user;
        const made = action.approval;
        if (made !== undefined) {
          const same =
            made.approver.user_id === user.id &&
            made.decision === body.decision &&
            made.snapshot_hash === body.snapshot_hash;
          if (same) return made; // replay: the stored answer, nothing written
          throw problem(409, "not_pending");
        }
        if (action.status.status.authorization !== "PENDING") throw problem(409, "not_pending");
        if (new Date(action.status.expires_at) <= now()) {
          set(action, "EXPIRED", "NOT_STARTED", true); // committed first, a fresh read shows it
          throw problem(409, "action_expired");
        }
        if (body.snapshot_hash !== action.status.snapshot_hash)
          throw problem(409, "snapshot_mismatch");
        // Managed: the worker's dispatch is queued. Delegated: nothing starts until the agent
        // asks for its execution token (ADR-007 §2.2), so execution stays NOT_STARTED.
        if (body.decision === "approve")
          set(action, "AUTHORIZED", delegated(action) ? "NOT_STARTED" : "QUEUED", false);
        else set(action, "REJECTED", "NOT_STARTED", true);
        action.approval = {
          action_id: actionId,
          decision: body.decision,
          snapshot_hash: body.snapshot_hash,
          approver: { user_id: user.id, display_name: user.display_name ?? "" },
          decided_at: now().toISOString(),
        };
        return action.approval;
      }),
    resolveAction: (id, body) =>
      later(() => {
        const action = find(id);
        const checked = checkNote(body.note);
        if (!checked.ok) throw problem(400, "validation_failed");
        if (body.resolution === "confirmed_executed" && !delegated(action))
          throw problem(400, "validation_failed"); // "delegated only"
        const answer = (resolution: typeof body.resolution) => ({
          action_id: id,
          execution_status:
            resolution === "confirmed_executed" ? ("SUCCEEDED" as const) : ("FAILED" as const),
          evidence_level: "self_reported" as const,
        });
        const settled = action.resolved;
        if (settled !== undefined) {
          if (settled.resolution !== body.resolution) throw problem(409, "not_unknown");
          return answer(settled.resolution); // the same resolution again: the same answer
        }
        if (action.status.status.execution !== "UNKNOWN") throw problem(409, "not_unknown");
        action.resolved = { resolution: body.resolution, note: checked.note };
        const { status } = action;
        action.status = {
          ...status,
          status: {
            ...status.status,
            execution: answer(body.resolution).execution_status,
          },
          closed_at: now().toISOString(),
          evidence_level: "self_reported",
        };
        return answer(body.resolution);
      }),
    cancelAction: (id) =>
      later(() => {
        const action = find(id);
        const cancelled = action.status.status.authorization === "CANCELLED";
        if (!cancelled && !stopBeforeDispatch(action, "CANCELLED")) throw problem(409, "too_late");
        return {
          action_id: id,
          authorization_status: "CANCELLED" as const,
          cancelled_at: action.status.closed_at ?? now().toISOString(),
        };
      }),
  };
}

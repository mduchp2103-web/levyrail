import {
  type AdapterRegistry,
  type AnySnapshot,
  HTTP_CHECK_PORT,
  type HttpCheckPort,
  type ObserveResult,
} from "@levyrail/actions-core";
import type { Json } from "@levyrail/contracts";
import {
  type CheckOutcome,
  type ClaimedJob,
  type Db,
  type Observation,
  actionSnapshots,
  actions,
  recordObservation,
  withOrg,
} from "@levyrail/db";
import { and, eq, sql } from "drizzle-orm";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorRead,
  type ConnectorReadRequest,
} from "@levyrail/connectors-verified";
import { connectorOutcome, judgeConnectorRead } from "./verify/connector-check.js";
import { type HttpCheckOptions, checkHttp } from "./verify/http-check.js";
import { type VerifyDeps, connectorPortFor } from "./verify/run.js";

export interface ObserveDeps {
  readonly db: Db;
  readonly now: () => Date;
  readonly registry: AdapterRegistry;
  /** The settings of the bounded read; without them nothing can be read and the job waits. */
  readonly publicCheck?: HttpCheckOptions;
  readonly connector?: VerifyDeps["connector"] | undefined;
}

/**
 * The reconcile job of a generic, delegated action whose execution is UNKNOWN (ADR-007 §2.4
 * item 1, docs/lev-013/spec.md §5c): one read-only observation by the adapter, with no
 * transaction open, then the stored row and its consequence in one transaction. Everything is
 * read from the action's own row under its org — never from a request or a job payload — and
 * only when the adapter's plan for the approved snapshot is exactly the plan stored at propose.
 * An action that cannot be observed ends its job with nothing stored.
 */
export async function runObserve(deps: ObserveDeps, job: ClaimedJob) {
  const [t] = await withOrg(deps.db, job.orgId, (tx) =>
    tx
      .select({
        type: actions.type,
        mode: actions.executionMode,
        planned: actions.plannedChecks,
        snapshot: actionSnapshots.content,
        erased: sql<boolean>`exists (select 1 from org_content_erasures e where e.org_id = ${actions.orgId})`,
      })
      .from(actions)
      .leftJoin(actionSnapshots, eq(actionSnapshots.actionId, actions.id))
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId))),
  );
  if (t === undefined) return "skipped" as const;
  const record = (seen: Observation | null) =>
    withOrg(deps.db, job.orgId, (tx) => recordObservation(tx, job, seen, deps.now()));
  const adapter = deps.registry.resolve(t.type, t.mode === "managed" ? "managed" : "delegated");
  // Erased content is not observed (ADR-010 §2.4 point 1): the job ends with nothing stored.
  if (t.mode !== "delegated" || t.snapshot === null || t.erased) return record(null);
  if ("refused" in adapter || adapter.observe_result === undefined) return record(null);
  const snapshot = t.snapshot as AnySnapshot;
  const names = adapter.verification_plan(snapshot).map((c) => c.check);
  const [check] = names;
  if (check === undefined || names.join(",") !== (t.planned ?? []).join(",")) return record(null);
  const options = deps.publicCheck;
  if (options === undefined) return "skipped" as const;
  // The port keeps what was read: the stored evidence is the read's, whatever the adapter says.
  let read: CheckOutcome | null = null;
  const port: HttpCheckPort = async (params) => {
    read = await checkHttp(params, options, deps.now);
    return { result: read.result, evidence: read.evidence as Json };
  };
  // The connector read is kept the same way: the stored evidence is the worker's own judgement
  // of the very read the adapter saw.
  const [planned] = adapter.verification_plan(snapshot);
  const raw = connectorPortFor(
    { db: deps.db, publicCheck: options, connector: deps.connector },
    job.orgId,
  );
  const connector = async (req: ConnectorReadRequest) => {
    const answer = await (raw as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req);
    // No account here: an observation writes no verification_results row (ADR-037 §2 is the
    // verifier's). Pass readAccountOf(answer) if this ever records the read.
    read = connectorOutcome(judgeConnectorRead(planned?.params, answer), deps.now);
    return answer;
  };
  let seen: ObserveResult;
  try {
    seen = await adapter.observe_result({
      org_id: job.orgId,
      action_id: job.actionId,
      snapshot,
      credential_ref: null,
      ports: { [HTTP_CHECK_PORT]: port, [CONNECTOR_READ_PORT]: connector },
    });
  } catch {
    seen = { kind: "inconclusive", code: "observe_failed" };
  }
  const done = read as CheckOutcome | null;
  if (done === null)
    return record({
      check,
      result: "inconclusive",
      evidence: {
        fetched_at: deps.now().toISOString(),
        error: seen.kind === "inconclusive" ? seen.code : "not_read",
      },
      checkedAt: deps.now(),
    });
  // A connector read passes only after the same address checks as `http_check` (bounded-http), which
  // do not hand their class on. With no private host allowed (every environment but development)
  // that class is `public`; where one is allowed, the read is not shown as public.
  const addressClass =
    done.addressClass ??
    (done.check === CONNECTOR_CHECK && done.result === "pass"
      ? options.devPrivateHosts.size === 0
        ? "public"
        : "dev_allowed"
      : undefined);
  return record({
    check: done.check,
    // `present` only when the stored read itself passed.
    result: seen.kind === "present" && done.result !== "pass" ? "inconclusive" : seen.kind,
    ...(addressClass === undefined ? {} : { addressClass }),
    evidence: done.evidence,
    checkedAt: done.checkedAt,
  });
}

import { approverLabel, verifiedHolds } from "./evidence.js";
import type { ActionReceipt } from "./levyrail-api.js";
import { statusLabel } from "./ui/Badge.js";
import type { TimelineStep } from "./ui/Timeline.js";

/**
 * The receipt's steps for ui/Timeline (redesign spec v1: proposed → approval → execution →
 * read-back), from the receipt the API sent and nothing else. A step is "done" only on the API's
 * word; the read-back only with stored evidence that holds (hard rule 6), so an executor's
 * SUCCEEDED alone never marks it. A word this page does not know is "unknown", never "done". A
 * step's time is left out when the receipt carries none: none is made up.
 *
 * No signature step yet: a signature's presence says nothing (a sandbox one never checks out), and
 * only the verifier's verdict may say "signed" (`ReceiptSignature`). The step comes when it can
 * follow that verdict (C9 B1 on #1769).
 */
type Receipt = Pick<
  ActionReceipt,
  "authorization" | "execution" | "verification" | "events" | "snapshot"
>;

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * True when the approved snapshot is an `http.request` that declares no check: a
 * `levyrail.action.v1` whose payload is a `levyrail.http_request.v1` without `verification`
 * (ADR-006 §2.8, the shape `declaredHttpCheck` reads in the contracts). Such an action is never
 * read back, so "not yet" would wait for ever (C6's quickstart walk, ops #5 8070927616 item 4).
 * An erased or unreadable snapshot says nothing, so it is false: the page keeps its usual words.
 */
export function asksNoCheck(snapshot: { schema: string; content: unknown }): boolean {
  const content = record(snapshot.content);
  if (snapshot.schema !== "levyrail.action.v1" || content === null) return false;
  if (
    !Object.hasOwn(content, "payload_schema") ||
    content.payload_schema !== "levyrail.http_request.v1"
  )
    return false;
  const payload = Object.hasOwn(content, "payload") ? record(content.payload) : null;
  return payload !== null && !Object.hasOwn(payload, "verification");
}

/** The read-back step's words when the action asked for no check. */
export const NO_CHECK_ASKED = "No check was asked for";

const AUTH_STOPPED = new Set(["DENIED", "REJECTED", "EXPIRED", "INVALIDATED", "CANCELLED"]);
const RUNNING = new Set(["QUEUED", "DISPATCHING"]);

function approval(r: Receipt, undo: boolean | null): TimelineStep {
  const { status, approval: decision } = r.authorization;
  const step = { id: "approval", label: "Approval" };
  // F14-16 (ADR-020 A6 item 5): an undo is never authorized by a policy ALLOW (§2.4). When the page
  // cannot tell (`null`), the step claims neither: true of both (C7 8180376456 Q2).
  if (status === "AUTHORIZED" && decision === null && undo === null)
    return { ...step, state: "done", detail: "Authorized; no approval record" };
  if (status === "AUTHORIZED" && decision === null && undo)
    return {
      ...step,
      state: "unknown",
      detail: "An undo needs a person's approval; none is recorded",
    };
  if (status === "AUTHORIZED")
    return decision === null
      ? { ...step, state: "done", detail: "Allowed by policy" }
      : {
          ...step,
          state: "done",
          at: decision.decided_at,
          detail: `By ${approverLabel(decision.approver.display_name)}`,
        };
  if (status === "PENDING") return { ...step, state: "current", detail: "Waiting for a person" };
  if (AUTH_STOPPED.has(status))
    return {
      ...step,
      state: "failed",
      ...(decision === null ? {} : { at: decision.decided_at }),
      detail: statusLabel(status),
    };
  return { ...step, state: "unknown", detail: statusLabel(status) };
}

/** The decision ended before the action ran (withdrawn while queued, 0028): it never will (F8-8). */
function willNotRun(r: Receipt): boolean {
  const e = r.execution.status;
  return AUTH_STOPPED.has(r.authorization.status) && (e === "NOT_STARTED" || e === "QUEUED");
}
const WILL_NOT_RUN = "Will not run";

function execution(r: Receipt): TimelineStep {
  const e = r.execution;
  const step = { id: "execution", label: "Execution" };
  if (willNotRun(r) && !e.manual_check_required && !e.reconciliation_pending)
    return { ...step, state: "skipped", detail: WILL_NOT_RUN };
  const at = e.closed_at === null ? {} : { at: e.closed_at };
  if (e.status === "UNKNOWN" || e.manual_check_required || e.reconciliation_pending)
    return { ...step, state: "unknown", detail: "The outcome is not known" };
  if (e.status === "SUCCEEDED") return { ...step, state: "done", ...at };
  if (e.status === "FAILED") return { ...step, state: "failed", ...at };
  if (RUNNING.has(e.status)) return { ...step, state: "current", detail: statusLabel(e.status) };
  if (e.status === "NOT_STARTED") return { ...step, state: "pending" };
  return { ...step, state: "unknown", detail: statusLabel(e.status) };
}

function readBack(r: Receipt, erasedAt: string | null): TimelineStep {
  const { status, results } = r.verification;
  const step = { id: "read-back", label: "Read-back check" };
  // By the instant, not the text: RFC 3339 times with other offsets or fractions do not sort as text.
  const times = results.map((x) => x.checked_at).sort((a, b) => Date.parse(a) - Date.parse(b));
  const last = times.length === 0 ? {} : { at: times[times.length - 1] as string };
  if (verifiedHolds(r.execution.status, status, results, erasedAt))
    return { ...step, state: "done", ...last, detail: "Stored evidence below" };
  if (status === "FAILED") return { ...step, state: "failed", ...last };
  if (status === "NOT_CHECKED" && willNotRun(r))
    return { ...step, state: "skipped", detail: WILL_NOT_RUN };
  if (status === "NOT_CHECKED")
    return asksNoCheck(r.snapshot)
      ? { ...step, state: "skipped", detail: NO_CHECK_ASKED }
      : { ...step, state: "pending" };
  return { ...step, state: "unknown", ...last, detail: "No stored evidence that holds" };
}

/**
 * `undo`: the action undoes another (`undoes` set). `ReceiptV1` does not carry it yet, so the page
 * passes it from the action's status (ADR-020 A6 item 5); `null` when it could not learn it.
 */
export function receiptSteps(
  r: Receipt,
  erasedAt: string | null,
  undo: boolean | null = false,
): TimelineStep[] {
  const first = [...r.events].sort((a, b) => a.seq - b.seq)[0];
  return [
    {
      id: "proposed",
      label: "Proposed",
      state: "done",
      ...(first === undefined ? {} : { at: first.occurred_at }),
    },
    approval(r, undo),
    execution(r),
    readBack(r, erasedAt),
  ];
}

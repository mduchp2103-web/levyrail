import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem } from "./api.js";
import {
  approverLabel,
  evidenceLabel,
  modeLabel,
  verificationLabel,
  verifiedHolds,
} from "./evidence.js";
import { describeTarget, targetKnown } from "./levyrail-api.js";
import type { ActionReceipt, ActionStatus, LevyrailApi, ReceiptTarget } from "./levyrail-api.js";
import type { StatusAdditions } from "./planned.js";
import { Link } from "./router.js";

type Api = Pick<LevyrailApi, "getAction" | "getActionReceipt" | "decideApproval">;
type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly status: ActionStatus; readonly receipt: ActionReceipt };

/** The server refused the decision because the action is no longer what was shown. */
const CHANGED = new Set(["snapshot_mismatch", "not_pending", "action_expired"]);

/** Proposal content is shown as text, never as markup (dashboard-screens.md). */
function Content({ value }: { value: unknown }) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return <pre>{JSON.stringify(value, null, 2)}</pre>;
  return (
    <dl>
      {Object.entries(value).map(([name, v]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>
            <pre>{typeof v === "string" ? v : JSON.stringify(v, null, 2)}</pre>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The site and post of the status are the target of the receipt. A target kind this page does not
 * know is not compared: it is never offered for a decision (`targetKnown`).
 */
function sameTarget(status: ActionStatus, target: ReceiptTarget): boolean {
  if (!targetKnown(target)) return true;
  if (target.kind === "generic") return status.site_id === null && status.post_id === null;
  return status.site_id === target.site_id && status.post_id === target.post_id;
}

/**
 * Action detail and review (spec LEV-005 §3.1). A decision carries the hash of the snapshot on
 * the screen (hard rule 4): the content and the hash come from one receipt answer, and the
 * buttons exist only while the status answer names the same hash. After every decision, accepted
 * or refused, the action is loaded again; a decision is never sent a second time by the page.
 */
export function ActionDetail({ api, id }: { api: Api; id: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(0);
  // One decision per review: set before the request leaves, cleared when its reload starts.
  const deciding = useRef(false);

  const load = useCallback(() => {
    const mine = ++latest.current;
    setState({ kind: "loading" }); // nothing decidable stays on the screen while loading
    deciding.current = false;
    Promise.all([api.getAction(id), api.getActionReceipt(id)]).then(
      ([status, receipt]) => {
        if (mine === latest.current) setState({ kind: "ready", status, receipt });
      },
      (err: unknown) => {
        if (mine !== latest.current) return;
        const missing = err instanceof ApiProblem && err.problem.status === 404;
        setState({ kind: missing ? "missing" : "failed" });
      },
    );
  }, [api, id]);
  useEffect(() => {
    setNotice(null); // a notice belongs to the decision just made, not to a later visit
    load();
  }, [load]);

  async function decide(decision: "approve" | "reject", shownHash: string) {
    if (deciding.current) return;
    deciding.current = true;
    setState({ kind: "loading" });
    try {
      await api.decideApproval(id, { decision, snapshot_hash: shownHash });
      setNotice(decision === "approve" ? "Approved." : "Rejected.");
    } catch (err) {
      const problem = err instanceof ApiProblem ? err.problem : null;
      setNotice(
        problem === null || problem.status >= 500 || problem.code === "invalid_response"
          ? // No answer, or one that says nothing about the decision: the outcome is unknown.
            "Your decision could not be confirmed. The current state of the action is shown below."
          : CHANGED.has(problem.code)
            ? "This action changed since you opened it, so your decision was not recorded. Its current state is shown below."
            : `Your decision was refused (${problem.code}) and was not recorded.`,
      );
    }
    load();
  }

  if (state.kind === "loading") return <p role="status">Loading…</p>;
  if (state.kind === "missing")
    return (
      <p role="alert">
        Not found. The action does not exist or is not visible to you.{" "}
        <Link to="/">Back to approvals</Link>
      </p>
    );
  if (state.kind === "failed")
    return (
      <p role="alert">
        Could not load the action.{" "}
        <button
          type="button"
          onClick={() => {
            setNotice(null);
            load();
          }}
        >
          Try again
        </button>
      </p>
    );

  const { status, receipt } = state;
  const { snapshot, target, authorization } = receipt;
  // Two answers, one action: if they disagree it changed between the reads.
  const consistent =
    sameTarget(status, target) &&
    status.snapshot_hash === snapshot.hash &&
    status.status.authorization === authorization.status &&
    status.status.execution === receipt.execution.status &&
    status.status.verification === receipt.verification.status;
  // A decision is offered only on what the page can show in full: the content and the target.
  const reviewable =
    consistent && status.status.authorization === "PENDING" && snapshot.content !== null;
  const approval = authorization.approval;
  const more: ActionStatus & StatusAdditions = status;
  return (
    <article>
      <h1>{receipt.type}</h1>
      {notice !== null && <p role="status">{notice}</p>}
      <dl>
        {describeTarget(target).map(([label, text]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{text}</dd>
          </Fragment>
        ))}
        <dt>Snapshot hash</dt>
        <dd data-testid="snapshot-hash">{snapshot.hash}</dd>
        <dt>Authorization</dt>
        <dd>{status.status.authorization}</dd>
        <dt>Execution</dt>
        <dd>{status.status.execution}</dd>
        <dt>Verification</dt>
        <dd>{verificationLabel(status.status.verification, receipt.verification.results)}</dd>
        <dt>Execution mode</dt>
        <dd>{modeLabel(more.execution_mode)}</dd>
        <dt>Evidence level</dt>
        <dd>
          {evidenceLabel(
            more.evidence_level,
            // The receipt of the same load carries the evidence; without it "verified" does not hold.
            verifiedHolds(
              status.status.execution,
              status.status.verification,
              receipt.verification.results,
            ),
          )}
        </dd>
        <dt>Offer ends</dt>
        <dd>{authorization.expires_at}</dd>
        {approval !== null && (
          <>
            <dt>Decision</dt>
            <dd>
              {approval.decision} by {approverLabel(approval.approver.display_name)} at{" "}
              {approval.decided_at}
            </dd>
          </>
        )}
      </dl>
      <h2>Proposed content</h2>
      <Content value={snapshot.content} />
      <p>
        <Link to={`/actions/${encodeURIComponent(id)}/receipt`}>Receipt</Link>
      </p>
      {!consistent && (
        <p role="alert">
          This action changed while it was loading.{" "}
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              load();
            }}
          >
            Reload
          </button>
        </p>
      )}
      {consistent && status.status.authorization === "PENDING" && snapshot.content === null && (
        <p role="alert">This action has no content to review, so no decision is offered.</p>
      )}
      {reviewable && !targetKnown(target) && (
        <p role="alert">
          The target of this action cannot be shown by this page, so no decision is offered.
        </p>
      )}
      {reviewable && targetKnown(target) && (
        <p>
          <button type="button" onClick={() => void decide("approve", snapshot.hash)}>
            Approve this version
          </button>
          <button type="button" onClick={() => void decide("reject", snapshot.hash)}>
            Reject
          </button>
        </p>
      )}
    </article>
  );
}

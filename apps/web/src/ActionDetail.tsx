import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem } from "./api.js";
import type { ActionReceipt, ActionStatus, LevyrailApi } from "./levyrail-api.js";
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
 * Action detail and review (spec LEV-005 §3.1). A decision carries the hash of the snapshot on
 * the screen (hard rule 4): the content and the hash come from one receipt answer, and the
 * buttons exist only while the status answer names the same hash. After every decision, accepted
 * or refused, the action is loaded again; a decision is never sent a second time by the page.
 */
export function ActionDetail({ api, id }: { api: Api; id: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(() => {
    const mine = ++latest.current;
    setState({ kind: "loading" }); // nothing decidable stays on the screen while loading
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
  useEffect(load, [load]);

  async function decide(decision: "approve" | "reject", shownHash: string) {
    setState({ kind: "loading" });
    try {
      await api.decideApproval(id, { decision, snapshot_hash: shownHash });
      setNotice(decision === "approve" ? "Approved." : "Rejected.");
    } catch (err) {
      const code = err instanceof ApiProblem ? err.problem.code : "";
      setNotice(
        CHANGED.has(code)
          ? "This action changed since you opened it, so your decision was not recorded. Its current state is shown below."
          : "Your decision could not be confirmed. The current state of the action is shown below.",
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
        <button type="button" onClick={load}>
          Try again
        </button>
      </p>
    );

  const { status, receipt } = state;
  const { snapshot, target, authorization } = receipt;
  // Two answers, one action: if they disagree it changed between the reads.
  const consistent =
    status.snapshot_hash === snapshot.hash && status.status.authorization === authorization.status;
  const approval = authorization.approval;
  return (
    <article>
      <h1>{receipt.type}</h1>
      {notice !== null && <p role="status">{notice}</p>}
      <dl>
        <dt>Site</dt>
        <dd>{target.site_id}</dd>
        <dt>Post</dt>
        <dd>{target.post_id}</dd>
        <dt>Draft version</dt>
        <dd>{target.draft_version}</dd>
        <dt>Snapshot hash</dt>
        <dd data-testid="snapshot-hash">{snapshot.hash}</dd>
        <dt>Authorization</dt>
        <dd>{status.status.authorization}</dd>
        <dt>Execution</dt>
        <dd>{status.status.execution}</dd>
        <dt>Verification</dt>
        <dd>{status.status.verification}</dd>
        <dt>Offer ends</dt>
        <dd>{authorization.expires_at}</dd>
        {approval !== null && (
          <>
            <dt>Decision</dt>
            <dd>
              {approval.decision} by {approval.approver.display_name} at {approval.decided_at}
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
          <button type="button" onClick={load}>
            Reload
          </button>
        </p>
      )}
      {consistent && status.status.authorization === "PENDING" && (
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

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem } from "./api.js";
import { CostTable } from "./CostTable.js";
import type { ActionReceipt, LevyrailApi } from "./levyrail-api.js";
import type { ReceiptAdditions } from "./planned.js";
import { Link } from "./router.js";

type Receipt = ActionReceipt & ReceiptAdditions;
type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly receipt: Receipt };

const NOT_REPORTED = "not reported";
/** Only `verified` reads as verified (hard rule 6); anything unknown is shown as it came. */
const EVIDENCE: Readonly<Record<string, string>> = {
  verified: "Verified: Levyrail read the result itself and stored the evidence",
  observed: "Observed: Levyrail saw the outcome of its own call; no independent check",
  self_reported: "Self-reported by the customer: not checked by Levyrail",
};

/**
 * Private receipt (spec LEV-005 §3.1): authorization, execution, verification and cost are four
 * separate sections and none is derived from another. The four cost values are four columns.
 */
export function ReceiptPage({
  api,
  id,
}: {
  api: Pick<LevyrailApi, "getActionReceipt">;
  id: string;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const latest = useRef(0);
  const load = useCallback(() => {
    const mine = ++latest.current;
    setState({ kind: "loading" });
    api.getActionReceipt(id).then(
      (receipt) => {
        if (mine === latest.current) setState({ kind: "ready", receipt });
      },
      (err: unknown) => {
        if (mine !== latest.current) return;
        const missing = err instanceof ApiProblem && err.problem.status === 404;
        setState({ kind: missing ? "missing" : "failed" });
      },
    );
  }, [api, id]);
  useEffect(load, [load]);

  if (state.kind === "loading") return <p role="status">Loading…</p>;
  if (state.kind === "missing")
    return (
      <p role="alert">
        Not found. The receipt does not exist or is not visible to you.{" "}
        <Link to="/">Back to approvals</Link>
      </p>
    );
  if (state.kind === "failed")
    return (
      <p role="alert">
        Could not load the receipt.{" "}
        <button type="button" onClick={load}>
          Try again
        </button>
      </p>
    );

  const { receipt } = state;
  const { authorization, execution, verification, cost } = receipt;
  const level = receipt.evidence_level;
  // VERIFIED rests on the stored evidence behind it (hard rule 6): the receipt must carry results
  // and every one must pass; otherwise the page says UNKNOWN and why.
  const { results } = verification;
  const evidenced = results.length > 0 && results.every((r) => r.result === "pass");
  const verificationShown =
    verification.status === "VERIFIED" && !evidenced
      ? "UNKNOWN (the receipt says VERIFIED but does not carry passing evidence for every check)"
      : verification.status;
  // `verified` is a statement about an executed effect with evidence (ADR-007 §2.8).
  const verifiedHolds = verificationShown === "VERIFIED" && execution.status === "SUCCEEDED";
  const levelShown =
    level === undefined
      ? NOT_REPORTED
      : level === null
        ? "None yet"
        : level === "verified" && !verifiedHolds
          ? "Claimed, but this receipt does not carry a succeeded execution with passing evidence: treat as unconfirmed"
          : (EVIDENCE[level] ?? `${level} (not a level this page knows; treat as unconfirmed)`);
  return (
    <article>
      <h1>Receipt</h1>
      <p>
        {receipt.type} · action {receipt.action_id} · snapshot {receipt.snapshot.hash}
      </p>
      <dl>
        <dt>Execution mode</dt>
        <dd>{receipt.execution_mode ?? NOT_REPORTED}</dd>
        <dt>Evidence level</dt>
        <dd>{levelShown}</dd>
        <dt>Workflow</dt>
        <dd>{receipt.workflow_id}</dd>
        <dt>Target</dt>
        <dd>
          site {receipt.target.site_id}, post {receipt.target.post_id}, draft version{" "}
          {receipt.target.draft_version}
        </dd>
      </dl>

      <section aria-label="Authorization">
        <h2>Authorization</h2>
        <p>{authorization.status}</p>
        {authorization.approval !== null && (
          <p>
            {authorization.approval.decision} by {authorization.approval.approver.display_name} at{" "}
            {authorization.approval.decided_at}, on snapshot {authorization.approval.snapshot_hash}
          </p>
        )}
      </section>

      <section aria-label="Execution">
        <h2>Execution</h2>
        <p>{execution.status}</p>
        {execution.closed_at !== null && <p>Closed at {execution.closed_at}</p>}
        {execution.manual_check_required && (
          <p>The outcome is unknown: a manual check is required.</p>
        )}
        {execution.reconciliation_pending && (
          <p>The outcome is unknown: a read-only check is pending.</p>
        )}
        <ul>
          {execution.attempts.map((a) => (
            <li key={a.attempt_no}>
              Attempt {a.attempt_no} at {a.started_at}: {a.outcome ?? "no outcome recorded"}
            </li>
          ))}
        </ul>
      </section>

      <section aria-label="Verification">
        <h2>Verification</h2>
        <p>{verificationShown}</p>
        <ul>
          {verification.results.map((r) => (
            <li key={r.result_id}>
              {r.check}: {r.result} at {r.checked_at}
              <pre>{JSON.stringify(r.evidence, null, 2)}</pre>
            </li>
          ))}
        </ul>
      </section>

      <CostTable cost={cost} />

      <section aria-label="Events">
        <h2>Events</h2>
        <ol>
          {receipt.events.map((e) => (
            <li key={e.seq}>
              {e.occurred_at} · {e.axis}: {e.from} → {e.to} · {e.actor.kind} · {e.source}
              {e.reason !== null && ` · ${e.reason}`}
            </li>
          ))}
        </ol>
      </section>
      <p>
        <Link to={`/actions/${encodeURIComponent(receipt.action_id)}`}>Back to the action</Link>
      </p>
    </article>
  );
}

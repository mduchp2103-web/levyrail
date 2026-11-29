import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem } from "./api.js";
import type { ActionReceipt, LevyrailApi } from "./levyrail-api.js";
import { formatMicros } from "./money.js";
import type { CostValues, ReceiptAdditions, ReceiptAmount } from "./planned.js";
import { Link } from "./router.js";

type Receipt = ActionReceipt & ReceiptAdditions;
type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly receipt: Receipt };

const NOT_REPORTED = "not reported";
const BASIS: Readonly<Record<string, string>> = {
  provider_usage: "provider usage",
  provider_billing: "provider billing",
  server_cap: "server cap",
  customer_estimate: "customer estimate",
  customer_reported: "self-reported by the customer",
};
/** Only `verified` reads as verified (hard rule 6); anything unknown is shown as it came. */
const EVIDENCE: Readonly<Record<string, string>> = {
  verified: "Verified: Levyrail read the result itself and stored the evidence",
  observed: "Observed: Levyrail saw the outcome of its own call; no independent check",
  self_reported: "Self-reported by the customer: not checked by Levyrail",
};

function money(micros: string, currency: string): string {
  const text = formatMicros(micros);
  return text === null ? "unreadable amount" : `${text} ${currency}`;
}

/** One cost value. Pending is the word "pending"; a missing value is "not reported". Never 0. */
function Amount({ value, currency }: { value: ReceiptAmount | undefined; currency: string }) {
  if (value === undefined) return <>{NOT_REPORTED}</>;
  if (value.state === "not_applicable") return <>n/a ({value.note})</>;
  if (value.state === "pending")
    return (
      <>
        pending
        {value.reserved_micros !== undefined &&
          ` (reserved ${money(value.reserved_micros, currency)})`}
      </>
    );
  const basis = value.basis === undefined ? "" : ` (${BASIS[value.basis] ?? value.basis})`;
  if (value.exact === undefined)
    return (
      <>
        {money(value.amount_micros, currency)}
        {basis}
      </>
    );
  // The server rounded the fractional value up to the micro-unit; the exact value is on hover.
  return (
    <>
      <span title={`exact: ${value.exact.num}/${value.exact.den} micro-units, rounded up`}>
        {money(value.amount_micros, currency)}
      </span>
      {basis}
    </>
  );
}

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
  // VERIFIED needs stored evidence; a receipt that carries none is shown as UNKNOWN (rule 6).
  const hasEvidence = verification.results.some((r) => r.result === "pass");
  const verificationShown =
    verification.status === "VERIFIED" && !hasEvidence
      ? "UNKNOWN (the receipt says VERIFIED but carries no passing evidence)"
      : verification.status;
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
        <dd>
          {level === undefined
            ? NOT_REPORTED
            : level === null
              ? "None yet"
              : (EVIDENCE[level] ?? `${level} (not a level this page knows; treat as unverified)`)}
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

      <section aria-label="Cost">
        <h2>Cost</h2>
        <table>
          <thead>
            <tr>
              <th>Line</th>
              <th>Status</th>
              <th>Estimated</th>
              <th>Reserved</th>
              <th>Metered</th>
              <th>Reconciled</th>
            </tr>
          </thead>
          <tbody>
            {cost.lines.map((line: (typeof cost.lines)[number] & CostValues, i) => (
              <tr key={line.operation_id ?? `${line.kind}-${i}`}>
                <td>{line.kind}</td>
                <td>{line.cost_status}</td>
                <td>
                  <Amount value={line.estimated} currency={cost.currency} />
                </td>
                <td>
                  <Amount value={line.reserved} currency={cost.currency} />
                </td>
                <td>
                  <Amount value={line.metered} currency={cost.currency} />
                </td>
                <td>
                  <Amount value={line.reconciled} currency={cost.currency} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p data-testid="cost-total">
          Total:{" "}
          {cost.total.state === "known"
            ? money(cost.total.amount_micros, cost.currency)
            : cost.total.known_micros === "0"
              ? "pending"
              : `pending (known so far: ${money(cost.total.known_micros, cost.currency)})`}
        </p>
      </section>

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

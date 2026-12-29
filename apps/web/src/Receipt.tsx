import { receiptOutcome } from "./receipt-outcome.js";
import { Status, VERDICT } from "./v3/parts.js";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient, isDefiniteRefusal, type ApiClient } from "./api.js";
import { ConnectorRead } from "./ConnectorRead.js";
import { Confirmations } from "./Confirmations.js";
import type { ConfirmationsApi } from "./confirmations.js";
import { EvidencePackButton } from "./EvidencePackButton.js";
import type { PackApi } from "./evidence-pack.js";
import { PageHeader } from "./ui/PageHeader.js";
import { CostTable } from "./CostTable.js";
import {
  approverLabel,
  erasedAtOf,
  evidenceLabel,
  modeLabel,
  verificationLabel,
  verifiedHolds,
} from "./evidence.js";
import { targetRows } from "./approved-target.js";
import type { ActionReceipt, DelegatedExecution, LevyrailApi } from "./levyrail-api.js";
import type { ReceiptAdditions } from "./planned.js";
import { Link } from "./router.js";
import { PublicLink } from "./PublicLink.js";
import type { PublicationApi } from "./publication.js";
import { ReceiptSignature } from "./ReceiptSignature.js";
import type { SignatureCheck } from "./receipt-verdict.js";
import { isSandboxFlag, SANDBOX, SandboxNote } from "./SandboxNote.js";
import { SignatureNote, unsignedVerdict } from "./SignatureNote.js";
import { anchorsOf } from "./anchor-lines.js";
import { Loading, LoadFailed } from "./PageState.js";
import { StatusBadge } from "./ui/Badge.js";
import { StateCode, VerificationBadge } from "./StateBadge.js";
import { asksNoCheck, receiptSteps } from "./receipt-steps.js";
import { AbsoluteTime } from "./ui/Time.js";
import { Timeline } from "./ui/Timeline.js";
import { APPROVALS_PATH } from "./routes.js";

type Receipt = ActionReceipt & ReceiptAdditions;
/** How long the receipt waits for the action's status to tell whether it is an undo (F14-16). */
const UNDO_WAIT_MS = 2000;

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly receipt: Receipt; readonly undo: boolean | null };

/**
 * The receipt keeps its one "Target" row for a site and post (as merged); other targets as
 * described. A generic target that names nothing itself (a connector action, e.g. Notion) shows
 * the host and URL of its approved snapshot, which the same receipt carries, labelled "Target (as
 * approved)" once authorized, else "Target (as proposed)"; "not reported" only when neither names one.
 */
function receiptTargetRows(
  target: ActionReceipt["target"],
  content: unknown,
  approved: boolean,
): readonly (readonly [string, string])[] {
  const rows = targetRows(target, content, approved);
  // R10-F2: a site with a public host gives "Site" (the host) and "Site id"; without one, "Site
  // id" alone, so a UUID is never shown as the site's name. One line either way.
  const hosted = rows[0]?.[0] === "Site" && rows[1]?.[0] === "Site id";
  const [post, draft] = hosted ? [rows[2], rows[3]] : [rows[1], rows[2]];
  const name = hosted
    ? `${rows[0]?.[1]} (id ${rows[1]?.[1]})`
    : rows[0]?.[0] === "Site id"
      ? `id ${rows[0][1]}`
      : undefined;
  return name !== undefined &&
    rows.length === (hosted ? 4 : 3) &&
    post?.[0] === "Post" &&
    draft?.[0] === "Draft version"
    ? [["Target", `site ${name}, post ${post[1]}, draft version ${draft[1]}`]]
    : rows;
}

/**
 * Receipt: the delegated parts of the Execution section (ADR-007 §2.3, §2.4). The token is
 * Levyrail's permission to execute, not proof of anything; the report is the customer's own word
 * (evidence stays `self-reported`, shown in the evidence row). A late report concluded nothing.
 * A server that does not send these fields (the fake, an older answer) shows nothing here.
 */
const TOKEN_STATE: Record<string, string> = {
  live: "not used yet",
  redeemed: "used once",
  expired: "expired before it was used",
  revoked: "revoked before it was used",
};
function DelegatedParts({ execution }: { execution: object }) {
  const { token, report }: DelegatedExecution = execution;
  return (
    <>
      {token != null && (
        <p>
          Permission to execute: issued at {token.issued_at}, valid until {token.expires_at},{" "}
          {Object.hasOwn(TOKEN_STATE, token.state) ? TOKEN_STATE[token.state] : token.state}.
        </p>
      )}
      {report != null && (
        <p>
          Reported by the customer at {report.reported_at}: {report.outcome}
          {report.external_action_id !== null && `, their reference ${report.external_action_id}`}.
          {report.late &&
            " It arrived after the time the permission was valid until, so it did not settle the outcome."}
        </p>
      )}
    </>
  );
}

/** The newest version among the receipt's signatures: the one this page shows signed. */
function newestSignedVersion(signatures: unknown): number | null {
  if (!Array.isArray(signatures)) return null;
  const versions = signatures.flatMap((s: unknown) => {
    const v =
      typeof s === "object" && s !== null
        ? (s as { receipt_version?: unknown }).receipt_version
        : undefined;
    return typeof v === "number" && Number.isInteger(v) ? [v] : [];
  });
  return versions.length === 0 ? null : Math.max(...versions);
}

/** The confirmations client, when the page was given all four of its calls. */
function confirmationsOf(api: Partial<ConfirmationsApi>): ConfirmationsApi | undefined {
  const { listConfirmations, confirmAsAgency, withdrawConfirmation, requestConfirmationLink } = api;
  return listConfirmations && confirmAsAgency && withdrawConfirmation && requestConfirmationLink
    ? { listConfirmations, confirmAsAgency, withdrawConfirmation, requestConfirmationLink }
    : undefined;
}

/**
 * Private receipt (spec LEV-005 §3.1): authorization, execution, verification and cost are four
 * separate sections and none is derived from another. The four cost values are four columns.
 */
export function ReceiptPage({
  api,
  id,
  signatureCheck,
  keysClient,
  pack,
}: {
  api: Pick<LevyrailApi, "getActionReceipt"> &
    Partial<Pick<LevyrailApi, "getAction">> &
    Partial<PublicationApi> &
    Partial<ConfirmationsApi>;
  id: string;
  /**
   * The verifier of ADR-018 §6 and the issuer it must accept, as on the public receipt. Without
   * it, present signatures show no line: this page never says "signed" on its own.
   */
  signatureCheck?: SignatureCheck | undefined;
  /**
   * For tests only. The receipt keys are public and read without a credential: by default with a
   * client of their own that sends no cookie. Never the signed-in client: it refuses an answer
   * without this session's tag, which the keys file (not under /v1) never carries.
   */
  keysClient?: ApiClient | undefined;
  /**
   * The evidence pack download (ADR-034 §4.1), served with the dashboard (no build flag, ops #5
   * 8081071564). It sits in the page's top actions row next to the title, as on `/v` and `/r`
   * (C12, ops 8049865776): the pack is the receipt's own export, whether or not anyone has
   * confirmed it. Left out (tests), the page keeps its plain title.
   */
  pack?: PackApi | undefined;
}) {
  const anonymousKeys = useMemo(
    () => createApiClient((url, init) => fetch(url, { ...init, credentials: "omit" })),
    [],
  );
  const [state, setState] = useState<State>({ kind: "loading" });
  const latest = useRef(0);
  // An answer that lands after the page has gone is dropped: setting state then reaches for a
  // window that may be gone (as ApiKeys, C11 run 51778758381).
  useEffect(
    () => () => {
      latest.current++;
    },
    [],
  );
  const load = useCallback(() => {
    const mine = ++latest.current;
    setState({ kind: "loading" });
    // F14-16 (ADR-020 A6 item 5): whether it is an undo comes from the action's status until
    // `ReceiptV1` carries `undoes`; a status that fails to load leaves the receipt as it was.
    // At most UNDO_WAIT_MS: a status that never answers must not hold the receipt back. A status
    // that fails or is late gives `null` (unknown), never `false` (C7 8180376456 Q2).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const undoOf: Promise<boolean | null> =
      api.getAction === undefined
        ? Promise.resolve(false)
        : Promise.race([
            api.getAction(id).then(
              (status) => typeof (status as { undoes?: unknown }).undoes === "string",
              () => null,
            ),
            new Promise<null>((done) => {
              timer = setTimeout(() => {
                done(null);
              }, UNDO_WAIT_MS);
            }),
          ]).finally(() => {
            clearTimeout(timer);
          });
    api.getActionReceipt(id).then(
      (receipt) => {
        void undoOf.then((undo) => {
          if (mine === latest.current) setState({ kind: "ready", receipt, undo });
        });
      },
      (err: unknown) => {
        if (mine !== latest.current) return;
        const missing = isDefiniteRefusal(err) && err.problem.status === 404;
        setState({ kind: missing ? "missing" : "failed" });
      },
    );
  }, [api, id]);
  useEffect(load, [load]);

  // The page keeps its one h1 in every state (#1033).
  if (state.kind === "loading")
    return (
      <>
        <h1>Receipt</h1>
        <Loading />
      </>
    );
  if (state.kind === "missing")
    return (
      <>
        <h1>Receipt</h1>
        <p role="alert">
          Not found. The receipt does not exist or is not visible to you.{" "}
          <Link className="go" to={APPROVALS_PATH}>
            Back to approvals
          </Link>
        </p>
      </>
    );
  if (state.kind === "failed")
    return (
      <>
        <h1>Receipt</h1>
        <LoadFailed onRetry={load}>Could not load the receipt.</LoadFailed>
      </>
    );

  const { receipt } = state;
  const { authorization, execution, verification, cost } = receipt;
  const level = receipt.evidence_level;
  // VERIFIED rests on the stored evidence behind it (hard rule 6): the receipt must carry results
  // and every one must pass; otherwise the page says UNKNOWN and why.
  const { results } = verification;
  const erasedAt = erasedAtOf(receipt.snapshot);
  const verificationShown = verificationLabel(verification.status, results, erasedAt);
  // `verified` is a statement about an executed effect with evidence (ADR-007 §2.8).
  const levelShown = evidenceLabel(
    level,
    verifiedHolds(execution.status, verification.status, results, erasedAt),
  );
  const verdict = receiptOutcome({
    authorization: authorization.status,
    execution: execution.status,
    verification: verification.status,
    results,
    level,
    erasedAt,
  });
  const signature = unsignedVerdict(receipt.signatures, receipt.unsigned_reason);
  // A sandbox receipt cannot be made public (ADR-014 §2.6): its note says so, no button.
  const setPublication = isSandboxFlag(receipt.sandbox) ? undefined : api.setPublication;
  const confirmations = confirmationsOf(api);
  return (
    <article>
      {pack === undefined ? (
        <h1>Receipt</h1>
      ) : (
        <PageHeader
          title="Receipt"
          actions={
            <EvidencePackButton pack={pack} target={{ kind: "action", id: receipt.action_id }} />
          }
        />
      )}
      {verdict !== null && (
        // Web v3: the verdict first, with the sentence of its evidence (C12's receipt.html item 1).
        <p className="receipt-verdict" data-testid="receipt-verdict">
          <Status tone={VERDICT[verdict.key]?.tone ?? "neutral"}>
            {VERDICT[verdict.key]?.word ?? verdict.key}
          </Status>
          {verdict.sentence !== null && <> {verdict.sentence}</>}
        </p>
      )}
      {isSandboxFlag(receipt.sandbox) && <SandboxNote />}
      {erasedAt !== null && (
        <p role="note">
          The content of this action was erased at {erasedAt} at the customer's request. The record
          of what happened is kept.
        </p>
      )}
      <dl>
        <dt>Execution mode</dt>
        <dd>{modeLabel(receipt.execution_mode)}</dd>
        <dt>Evidence level</dt>
        <dd>{levelShown}</dd>
        <dt>Workflow</dt>
        <dd>{receipt.workflow_id ?? "none"}</dd>
        {receiptTargetRows(
          receipt.target,
          receipt.snapshot.content,
          receipt.authorization.status === "AUTHORIZED",
        ).map(([label, text]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{text}</dd>
          </Fragment>
        ))}
      </dl>

      <div
        className={`receipt-layout${setPublication === undefined ? "" : " receipt-layout--side"}`}
      >
        <div className="receipt-main">
          {/* The steps at a glance (redesign spec v1); the sections under it hold the detail. */}
          <section aria-label="Steps" className="lr-card receipt-card">
            <h2>Steps</h2>
            <Timeline
              label="Steps of this action"
              steps={receiptSteps(receipt, erasedAt, state.undo)}
            />
          </section>
          <section aria-label="Authorization" className="lr-card receipt-card">
            <h2>Authorization</h2>
            {/* The state in words, then the API's code; the tone never carries the meaning alone. */}
            <p>
              <StatusBadge status={authorization.status} />
              <StateCode code={authorization.status} />
            </p>
            {authorization.approval !== null && (
              <p>
                {authorization.approval.decision === "approve" ? "Approved" : "Rejected"} by{" "}
                {approverLabel(authorization.approval.approver.display_name)} at{" "}
                <AbsoluteTime at={authorization.approval.decided_at} />, on snapshot{" "}
                {authorization.approval.snapshot_hash}
              </p>
            )}
          </section>

          <section aria-label="Execution" className="lr-card receipt-card">
            <h2>Execution</h2>
            <p>
              <StatusBadge status={execution.status} />
              <StateCode code={execution.status} />
            </p>
            {execution.closed_at !== null && (
              <p>
                {/* An action rejected, cancelled or expired before it ran also has a closing
                time; "Closed at" alone read as if a run had closed (walk 20). */}
                {execution.status === "NOT_STARTED" ? "Closed without running at " : "Closed at "}
                <AbsoluteTime at={execution.closed_at} />
              </p>
            )}
            {execution.manual_check_required && (
              <p>The outcome is unknown: a manual check is required.</p>
            )}
            {/* What the owner does next (walk 20): a delegated action is settled on its page; a
            managed one is never sent again on its own (hard rule 5), so the site is checked. */}
            {execution.status === "UNKNOWN" &&
              (receipt.execution_mode === "delegated" ? (
                <p>
                  Your agent ran it, so you say what happened:{" "}
                  <Link to={`/actions/${encodeURIComponent(receipt.action_id)}`}>
                    settle the unknown outcome on the action page
                  </Link>
                  .
                </p>
              ) : (
                execution.manual_check_required && (
                  <p>
                    Levyrail will not send it again on its own. Check on the site whether the change
                    was made.
                  </p>
                )
              ))}
            {execution.reconciliation_pending && (
              <p>The outcome is unknown: a read-only check is pending.</p>
            )}
            <DelegatedParts execution={execution} />
            {/* No empty list: a screen reader says "list, 0 items" (walk 12, finding 9). */}
            {execution.attempts.length > 0 && (
              <ul>
                {execution.attempts.map((a) => (
                  <li key={a.attempt_no}>
                    Attempt {a.attempt_no} at {a.started_at}: {a.outcome ?? "no outcome recorded"}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Verification" className="lr-card receipt-card">
            <h2>Verification</h2>
            <p>
              <VerificationBadge
                status={verification.status}
                label={verificationShown}
                words
                code
              />
            </p>
            {verification.status === "NOT_CHECKED" && asksNoCheck(receipt.snapshot) && (
              <p>This action did not ask for a check.</p>
            )}
            {verification.results.length > 0 && (
              <ul>
                {verification.results.map((r) => (
                  <li key={r.result_id}>
                    {r.check}: {r.result} at {r.checked_at}
                    {r.evidence === null ? (
                      <p>
                        {erasedAt !== null
                          ? "The evidence was erased with the content."
                          : "No evidence is stored for this check."}
                      </p>
                    ) : r.check === "connector_read" ? (
                      <ConnectorRead evidence={r.evidence} result={r.result} type={receipt.type} />
                    ) : (
                      <pre role="region" tabIndex={0} aria-label="Evidence">
                        {JSON.stringify(r.evidence, null, 2)}
                      </pre>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
          {/* ADR-034 §3: after Verification, before Events (C12's visuals). Only a verified, signed
              receipt can be confirmed; a sandbox one is never signed. */}
          {confirmations !== undefined &&
            !isSandboxFlag(receipt.sandbox) &&
            verificationShown === "VERIFIED" &&
            Array.isArray(receipt.signatures) &&
            receipt.signatures.length > 0 && (
              <Confirmations
                api={confirmations}
                actionId={receipt.action_id}
                currentVersion={newestSignedVersion(receipt.signatures)}
              />
            )}
        </div>
        {/* The side panel of redesign spec v1, only when it has something to hold: the public
            link. Cost and Events run the full width under it: the four cost values stay one
            table (hard rule 7) and need the room. */}
        {setPublication !== undefined && (
          <aside className="receipt-side" aria-label="Public link">
            <div className="lr-card receipt-card">
              <PublicLink api={{ setPublication }} actionId={receipt.action_id} />
            </div>
          </aside>
        )}
      </div>
      <div className="receipt-full">
        <div className="lr-card receipt-card">
          <CostTable cost={cost} />
        </div>
        <section aria-label="Events" className="lr-card receipt-card">
          <h2>Events</h2>
          {receipt.events.length === 0 ? (
            <p className="receipt-empty">No events recorded.</p>
          ) : (
            <ol>
              {receipt.events.map((e) => (
                <li key={e.seq}>
                  {e.occurred_at} · {e.axis}: {e.from} → {e.to} · {e.actor.kind} · {e.source}
                  {e.reason !== null && ` · ${e.reason}`}
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
      {/* Web v3: the ids, hashes and signature in one card at the end (C12's receipt.html item 5). */}
      <section aria-label="Ids and signature" className="lr-card receipt-card receipt-ids">
        <h2>Ids and signature</h2>
        <p className="receipt-meta">
          {receipt.type}
          {isSandboxFlag(receipt.sandbox) && ` · ${SANDBOX}`} · action {receipt.action_id} ·
          snapshot {receipt.snapshot.hash}
          {erasedAt !== null && " (kept as a record, no longer recomputable)"}
        </p>
        {signature !== null && <SignatureNote verdict={signature} />}
        {/* The receipt as the API answered it (kept unchanged in state): the verifier checks it. A
            sandbox action is never signed (ADR-018 §7, spec §6.6d), and `sandbox` is not in the
            signed payload, so signatures on one do not check out whatever the verifier says. */}
        {signatureCheck !== undefined &&
          Array.isArray(receipt.signatures) &&
          receipt.signatures.length > 0 &&
          (isSandboxFlag(receipt.sandbox) ? (
            <SignatureNote verdict={{ kind: "does_not_check_out" }} />
          ) : (
            <ReceiptSignature
              client={keysClient ?? anonymousKeys}
              receipt={receipt}
              check={signatureCheck}
              anchors={anchorsOf(receipt)}
            />
          ))}
      </section>
      <p>
        <Link className="go" back to={`/actions/${encodeURIComponent(receipt.action_id)}`}>
          Back to the action
        </Link>
      </p>
    </article>
  );
}

import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AGENT_AMOUNT, askedMoney } from "./asked-money.js";
import { offerEnds, whyItWaits } from "./approval-facts.js";
import { useReadCache } from "./read-cache.js";
import { actionTypeWords, hasTypeWords } from "./action-type-words.js";
import { isDefiniteRefusal } from "./api.js";
import {
  approverLabel,
  evidenceLabel,
  modeLabel,
  erasedAtOf,
  verificationLabel,
  verifiedHolds,
} from "./evidence.js";
import { targetRows } from "./approved-target.js";
import { targetKnown } from "./levyrail-api.js";
import type { ActionReceipt, ActionStatus, LevyrailApi, ReceiptTarget } from "./levyrail-api.js";
import type { StatusAdditions } from "./planned.js";
import { Link } from "./router.js";
import { isSandboxFlag, SANDBOX, SandboxNote } from "./SandboxNote.js";
import { EMPTY_DRAFT, type Draft, ResolveUnknown } from "./ResolveUnknown.js";
import type { Resolution, ResolutionApi } from "./resolution.js";
import { refocus } from "./focus.js";
import { LoadFailed, Loading } from "./PageState.js";
import { StatusBadge } from "./ui/Badge.js";
import { buttonClass } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import { Time } from "./ui/Time.js";
import { VerificationBadge } from "./StateBadge.js";
import { APPROVALS_PATH } from "./routes.js";
import { KILL_SWITCH_CHANGED } from "./PauseAll.js";
import type { AccountApi } from "./planned-account.js";
import { HIDDEN_NOTICE, Marked, hasHidden } from "./hidden-marks.js";

type Api = Pick<LevyrailApi, "getAction" | "getActionReceipt" | "decideApproval"> &
  // Without it the page offers no cancel (a caller that cannot cancel does not get the button).
  Partial<Pick<LevyrailApi, "cancelAction">> &
  // Same for the settlement of an UNKNOWN delegated action (docs/lev-005/screen-resolve.md).
  Partial<ResolutionApi> &
  // Without it an action waiting to run never says the agents are paused (R7-12c).
  Partial<Pick<AccountApi, "getKillSwitch">>;
type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "ready";
      readonly status: ActionStatus;
      readonly receipt: ActionReceipt;
      /**
       * Web v3 (C7 8102279818): the session's kept copy, drawn at once while both fresh reads are
       * out. Nothing is decided on it: every decision waits for the fresh pair, which replaces it.
       */
      readonly kept?: boolean;
      /** The fresh reads under a kept copy failed: still nothing to decide on; a retry is offered. */
      readonly checkFailed?: boolean;
    };

/** The page's two reads, as the session's read cache keeps them (memory only, per session). */
interface Pair {
  readonly status: ActionStatus;
  readonly receipt: ActionReceipt;
}
const keyOf = (id: string) => `action:${id}`;
function keptPair(value: unknown): Pair | null {
  return typeof value === "object" && value !== null && "status" in value && "receipt" in value
    ? (value as Pair)
    : null;
}

/** The server refused the decision because the action is no longer what was shown. */
const CHANGED = new Set(["snapshot_mismatch", "not_pending", "action_expired"]);

/**
 * Proposal content is shown as text, never as markup (dashboard-screens.md). A long field
 * scrolls, so its block is focusable and named; it is a group, not a region, so each content key
 * does not add a landmark (walk 21).
 */
function Content({ value }: { value: unknown }) {
  const base = useId();
  // R3-3: hidden characters are shown as markers, never applied; the notice is said once.
  // JSON.stringify answers undefined at run time for undefined, though its type says string.
  const json = JSON.stringify(value) as string | undefined;
  const notice = hasHidden(json ?? "") && (
    <p className="hidden-note" role="note">
      {HIDDEN_NOTICE}
    </p>
  );
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return (
      <>
        {notice}
        <pre role="group" tabIndex={0} aria-label="Proposed content" className="content-field">
          <Marked text={JSON.stringify(value, null, 2)} />
        </pre>
      </>
    );
  return (
    <>
      {notice}
      <dl>
        {Object.entries(value).map(([name, v], i) => (
          <div key={name}>
            <dt id={`${base}-${String(i)}`}>
              <Marked text={name} />
            </dt>
            <dd>
              {/* Text reads as text: it wraps in the body font, never runs off the card (C12 on #2215).
                Structured values keep the mono font, wrapped too. */}
              <pre
                role="group"
                tabIndex={0}
                aria-labelledby={`${base}-${String(i)}`}
                className={
                  typeof v === "string" ? "content-field content-field--text" : "content-field"
                }
              >
                <Marked text={typeof v === "string" ? v : JSON.stringify(v, null, 2)} />
              </pre>
            </dd>
          </div>
        ))}
      </dl>
    </>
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
/**
 * R6-12f: while the decision bar shows, its height is kept on the page's root, so the scroll
 * padding (styles.css) stops a focused control above it, not under it. A callback ref: the bar
 * comes and goes with the decision, and its height grows with the reject question.
 */
const BAR_HEIGHT = "--lr-decision-bar-height";
function useBarHeight(): (el: HTMLDivElement | null) => void {
  const observer = useRef<ResizeObserver | null>(null);
  return useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    const root = document.documentElement.style;
    if (el === null || typeof ResizeObserver === "undefined") {
      root.removeProperty(BAR_HEIGHT);
      return;
    }
    const ro = new ResizeObserver(() => {
      root.setProperty(BAR_HEIGHT, `${String(Math.ceil(el.getBoundingClientRect().height))}px`);
    });
    ro.observe(el);
    observer.current = ro;
  }, []);
}

export function ActionDetail({
  api,
  id,
  clientSwitch = false,
}: {
  api: Api;
  id: string;
  /** The page has the Clients switch in its menu (the signed-in app): not found names it (R10-F11). */
  clientSwitch?: boolean;
}) {
  const cache = useReadCache();
  const [state, setState] = useState<State>(() => {
    const kept = cache.peek(keyOf(id));
    const pair = kept?.kind === "ready" ? keptPair(kept.value) : null;
    return pair === null ? { kind: "loading" } : { kind: "ready", ...pair, kept: true };
  });
  const [notice, setNotice] = useState<string | null>(null);
  // A decision in flight (L3-F2): the action stays drawn, dimmed and busy, through the request
  // and the fresh read; nothing is said about it until both are in.
  const [sending, setSending] = useState<"approve" | "reject" | "cancel" | "resolve" | null>(null);
  const latest = useRef(0);
  // An answer that lands after the page has gone is dropped: setting state then reaches for a
  // window that may be gone (as ApiKeys, C11 run 51778758381).
  useEffect(
    () => () => {
      latest.current++;
    },
    [],
  );
  // One decision per review: set before the request leaves, cleared when its reload starts.
  const deciding = useRef(false);
  // The cancel confirmation is open (docs/lev-005/screen-cancel.md); one request per confirmation.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  // Reject asks first, as Cancel does (walk 6, W6-1): a final decision is never one tap.
  const [confirmingReject, setConfirmingReject] = useState(false);
  const rejectButton = useRef<HTMLButtonElement>(null);
  const backToReject = useRef(false);
  // What the person has typed to settle an UNKNOWN: kept across a refusal or a lost answer.
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  // Keyboard focus (WCAG 2.4.3): a decision reloads the whole page, so the button that was pressed
  // is gone; the notice that says what happened takes the focus, which also has it read out.
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const barRef = useBarHeight();
  const backToCancel = useRef(false);
  const shown = state.kind === "ready" && notice !== null && sending === null;
  useLayoutEffect(() => {
    if (shown) refocus(noticeRef.current);
  }, [shown, state]);
  // "Keep the action" goes away with its question: the button that opened it takes the focus back.
  useLayoutEffect(() => {
    if (!confirmingCancel && backToCancel.current) {
      backToCancel.current = false;
      cancelButton.current?.focus();
    }
  }, [confirmingCancel]);
  useLayoutEffect(() => {
    if (!confirmingReject && backToReject.current) {
      backToReject.current = false;
      rejectButton.current?.focus();
    }
  }, [confirmingReject]);

  const load = useCallback(
    (afterDecision = false) => {
      const mine = ++latest.current;
      // A kept copy of this session is drawn, but checking: nothing is decided on it (C7). Without
      // one, nothing decidable stays on the screen while loading, as before. After a decision the
      // page as it was stays drawn, busy and with every button disabled, until the fresh read.
      const kept = cache.peek(keyOf(id));
      const pair = kept?.kind === "ready" ? keptPair(kept.value) : null;
      if (!afterDecision)
        setState(pair === null ? { kind: "loading" } : { kind: "ready", ...pair, kept: true });
      deciding.current = false;
      setConfirmingCancel(false);
      const fresh = Promise.all([api.getAction(id), api.getActionReceipt(id)]).then(
        ([status, receipt]): Pair => ({ status, receipt }),
      );
      // Kept for the next visit only once both reads landed (the cache stores nothing that failed).
      void cache.load(keyOf(id), () => fresh, true, 0);
      fresh.then(
        ({ status, receipt }) => {
          if (mine !== latest.current) return;
          setState({ kind: "ready", status, receipt });
          setSending(null);
        },
        (err: unknown) => {
          if (mine !== latest.current) return;
          setSending(null);
          const missing = isDefiniteRefusal(err) && err.problem.status === 404;
          if (pair !== null && !missing)
            // The kept copy stays drawn, but no decision is ever made on it.
            setState({ kind: "ready", ...pair, kept: true, checkFailed: true });
          else setState({ kind: missing ? "missing" : "failed" });
        },
      );
    },
    [api, id, cache],
  );
  // Still checking after 2 s: the bar says so and offers a retry (C12 8102220763).
  const [slow, setSlow] = useState(false);
  const checking = state.kind === "ready" && state.kept === true;
  useEffect(() => {
    setSlow(false);
    if (!checking) return undefined;
    const t = window.setTimeout(() => {
      setSlow(true);
    }, 2_000);
    return () => {
      window.clearTimeout(t);
    };
  }, [checking, state]);
  useEffect(() => {
    setNotice(null); // a notice belongs to the decision just made, not to a later visit
    setDraft(EMPTY_DRAFT); // another action, another settlement
    load();
  }, [load]);

  // R7-12c: an action that waits for its agent says so only while the agents may run. The
  // switch is read with each fresh read of such an action, and again when it is changed here;
  // a switch that cannot be read claims nothing (the line stays as it was).
  const waitsToRun =
    state.kind === "ready" &&
    state.kept !== true &&
    state.status.status.authorization === "AUTHORIZED" &&
    state.status.status.execution === "NOT_STARTED";
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    setPaused(false);
    const read = api.getKillSwitch;
    if (!waitsToRun || read === undefined) return undefined;
    let live = true;
    const again = () => {
      read().then(
        (k) => {
          if (live) setPaused(k.org.state === "on" || k.global.state === "on");
        },
        () => undefined, // a lost read keeps what was last read
      );
    };
    again();
    window.addEventListener(KILL_SWITCH_CHANGED, again);
    return () => {
      live = false;
      window.removeEventListener(KILL_SWITCH_CHANGED, again);
    };
  }, [api, waitsToRun, state]);

  async function decide(decision: "approve" | "reject", shownHash: string) {
    if (deciding.current || checking || sending !== null) return;
    deciding.current = true;
    setSending(decision);
    try {
      await api.decideApproval(id, { decision, snapshot_hash: shownHash });
      setNotice(decision === "approve" ? "Approved." : "Rejected.");
    } catch (err) {
      setNotice(
        !isDefiniteRefusal(err)
          ? // No answer, or one that says nothing about the decision (a 5xx, a proxy's page, a 4xx
            // without a problem code of the API's own): the outcome is unknown (hard rule 5).
            "Your decision could not be confirmed. The current state of the action is shown below."
          : CHANGED.has(err.problem.code)
            ? "This action changed since you opened it, so your decision was not recorded. Its current state is shown below."
            : `Your decision was refused (${err.problem.code}) and was not recorded.`,
      );
    }
    cache.invalidate(keyOf(id)); // what was kept before the write is not drawn after it
    load(true);
  }

  async function cancel() {
    // The same latch as a decision: one request per review, cleared when the reload starts.
    if (deciding.current || checking || sending !== null || api.cancelAction === undefined) return;
    deciding.current = true;
    setSending("cancel"); // the action stays drawn, busy, as for a decision (R6-12c)
    try {
      await api.cancelAction(id);
      setNotice("Cancelled.");
    } catch (err) {
      setNotice(
        !isDefiniteRefusal(err)
          ? // No answer, or one that says nothing about the cancel: the outcome is unknown.
            "Your cancel could not be confirmed. The current state of the action is shown below."
          : err.problem.code === "too_late"
            ? "Too late to cancel: the action already started or ended (too_late). Its current state is shown below."
            : `Cancel was refused (${err.problem.code}) and did not take effect.`,
      );
    }
    cache.invalidate(keyOf(id)); // what was kept before the write is not drawn after it
    load(true);
  }

  async function resolve(resolution: Resolution, note: string) {
    // The same latch as a decision and a cancel: one request per review.
    if (deciding.current || checking || sending !== null || api.resolveAction === undefined) return;
    deciding.current = true;
    setSending("resolve"); // the action stays drawn, busy, as for a decision (R6-12c)
    try {
      const answer = await api.resolveAction(id, { resolution, note });
      setDraft(EMPTY_DRAFT);
      setNotice(
        `Recorded: ${answer.execution_status}, ${answer.evidence_level.replace("_", "-")}. This is your word, not a check by Levyrail. The cost stays pending until an operator settles it.`,
      );
    } catch (err) {
      setNotice(
        !isDefiniteRefusal(err)
          ? // A settlement is idempotent: the same one again gets the same answer, so it may be sent again.
            "Your answer could not be confirmed. The current state is shown below; if it is still UNKNOWN you can send the same answer again."
          : err.problem.code === "not_unknown"
            ? "This action is not UNKNOWN any more, or it was settled the other way. Its current state is shown below."
            : err.problem.code === "validation_failed"
              ? "The server refused the note or the answer, so nothing was recorded. Your text is kept below."
              : `Your answer was refused (${err.problem.code}) and was not recorded.`,
      );
    }
    cache.invalidate(keyOf(id)); // what was kept before the write is not drawn after it
    load(true);
  }

  // Until the action is shown its type is not known: the page still has its one h1 (#1033).
  if (state.kind === "loading")
    return (
      <>
        <h1>Action</h1>
        <Loading />
      </>
    );
  if (state.kind === "missing")
    return (
      <>
        <h1>Action</h1>
        <p role="alert">
          {/* R10-F11, words C9 8147136500: another client's action reads as "not found", so say
              where else it may be, and how to look there. */}
          {clientSwitch
            ? "Not found. This action does not exist, or it belongs to another client or workspace. To look there, switch with Clients in the menu."
            : "Not found. This action does not exist, or it belongs to a workspace you are not in."}{" "}
          <Link className="go" to={APPROVALS_PATH}>
            Back to approvals
          </Link>
        </p>
      </>
    );
  if (state.kind === "failed")
    return (
      <>
        <h1>Action</h1>
        {/* A decision, cancel or answer just sent says what became of it even when the page
            cannot be read again (R6-12b): the person must know whether it counted. */}
        {notice !== null && <p role="status">{notice}</p>}
        <LoadFailed
          onRetry={() => {
            setNotice(null);
            load();
          }}
        >
          Could not load the action.
        </LoadFailed>
      </>
    );

  const { status, receipt } = state;
  const { snapshot, target, authorization } = receipt;
  const asked = askedMoney(snapshot.content, receipt.type);
  // The agent's own figure never leads (L1-W1): it comes after the facts Levyrail stands behind.
  const agentSays = asked.filter(([label]) => label === AGENT_AMOUNT);
  const pendingOffer = authorization.status === "PENDING";
  const ends = pendingOffer ? offerEnds(authorization.expires_at, new Date()) : null;
  const goesTo =
    targetKnown(target) && target.kind === "generic" && typeof target.host === "string"
      ? target.host
      : null;
  const facts: (readonly [string, string])[] = [
    ...asked.filter(([label]) => label !== AGENT_AMOUNT),
    ...(goesTo === null ? [] : [["Goes to", goesTo] as const]),
    ...(ends === null
      ? []
      : [["Approve by", ends.left === null ? ends.at : `${ends.at} · ${ends.left}`] as const]),
    ...agentSays,
  ];
  const why = pendingOffer ? whyItWaits(receipt.policy) : [];
  // The bar's version slot while the fresh reads are out (C12 8102220763): the buttons keep
  // their size and place, disabled, so nothing shifts when they come alive.
  const checkLine = (
    <p role="status" className="lr-stat-hint decision-check">
      {state.checkFailed === true ? (
        <>Could not check for changes, so no decision can be made on this copy. </>
      ) : slow ? (
        <>Still checking for changes… </>
      ) : (
        <>Checking for changes…</>
      )}
      {(state.checkFailed === true || slow) && (
        <button
          type="button"
          onClick={() => {
            setNotice(null);
            load();
          }}
        >
          Retry
        </button>
      )}
    </p>
  );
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
  // Only a decision on what the page shows in full gets the bar.
  const decidable = reviewable && targetKnown(target);
  // Cancel is offered while nothing has been dispatched (api-spec §3.3), on two agreeing answers.
  const cancellable =
    api.cancelAction !== undefined &&
    consistent &&
    (status.status.authorization === "PENDING" || status.status.authorization === "AUTHORIZED") &&
    (status.status.execution === "NOT_STARTED" || status.status.execution === "QUEUED");
  const approval = authorization.approval;
  const more: ActionStatus & StatusAdditions = status;
  // The flag comes from the receipt of the same load (ADR-014 §2.6).
  const sandbox = isSandboxFlag(receipt.sandbox);
  // Only a delegated action can be left UNKNOWN for a person to settle here (ADR-007 §2.4).
  // Read as unknown: an older answer may carry no mode at all (W6-6's hint then names no one).
  const approveMode: unknown = more.execution_mode;
  const settleable =
    api.resolveAction !== undefined &&
    consistent &&
    status.status.execution === "UNKNOWN" &&
    more.execution_mode === "delegated";
  // Authorized but not started: two badges alone (NOT_STARTED, NOT_CHECKED) read as a failed
  // check. Without an approval record the policy allowed it (spec §2, ALLOW). Once its offer
  // has expired the agent can no longer run it, even before the expiry job marks it EXPIRED.
  const waiting =
    consistent &&
    status.status.authorization === "AUTHORIZED" &&
    status.status.execution === "NOT_STARTED";
  const expiresAt: unknown = (authorization as { expires_at?: unknown }).expires_at;
  const expired = typeof expiresAt === "string" && Date.parse(expiresAt) <= Date.now();
  // F14-16 (ADR-020 A6 item 5): an undo is never authorized by a policy ALLOW (§2.4), so an undo
  // with no approval record never reads as "Allowed by the policy". Read from the status, as an
  // unknown: an older answer may not carry `undoes`.
  const undoes: unknown = (status as { undoes?: unknown }).undoes;
  const undoWithoutApproval = typeof undoes === "string" && approval === null;
  const waitingLine = !waiting
    ? null
    : undoWithoutApproval
      ? "An undo always needs a person's approval, and none is recorded for this one. It should not run."
      : expired
        ? "The time to run this action has passed."
        : paused
          ? `${approval !== null ? "Approved" : "Allowed by the policy"}. All agents are paused, so it can run only after they are resumed.`
          : approval !== null
            ? "Approved. Waiting for the agent to run it."
            : "Allowed by the policy. Waiting for the agent to run it.";
  const rows = splitTechnical(
    targetRows(target, snapshot.content, status.status.authorization === "AUTHORIZED"),
  );
  return (
    <article
      aria-busy={sending !== null || undefined}
      className={sending !== null ? "is-sending" : undefined}
    >
      <h1>
        {actionTypeWords(receipt.type)}
        {sandbox && ` · ${SANDBOX}`}
      </h1>
      {hasTypeWords(receipt.type) && <p className="action-type-raw">{receipt.type}</p>}
      {sandbox && <SandboxNote />}
      {notice !== null && sending === null && (
        <p role="status" ref={noticeRef} tabIndex={-1}>
          {notice}
        </p>
      )}
      {waitingLine !== null && <p>{waitingLine}</p>}
      {/* Web v3: the facts a person decides on, first (R10-F1's money; C12's approval.html item 2). */}
      {facts.length > 0 && (
        <dl className="approval-facts" data-testid="approval-facts">
          {facts.map(([label, text]) => (
            <div key={label} className="approval-fact">
              <dt>{label}</dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
      )}
      {why.length > 0 && (
        <PlainCard title="Why it waits" className="why-waits">
          <ul aria-label="Why it waits">
            {why.map((r, i) => (
              <li key={i}>
                {r.rule === undefined ? (
                  r.text
                ) : (
                  <>
                    {r.text}
                    <code>{r.rule}</code>
                    {r.after}
                  </>
                )}
              </li>
            ))}
          </ul>
        </PlainCard>
      )}
      {/* Two cards, as on the receipt page (C12 8054523014); the decision stays outside them. */}
      <PlainCard title="Action">
        <dl>
          {rows.shown.map(([label, text]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{text}</dd>
            </Fragment>
          ))}
          {/* The state in words, as the Approvals table shows it (C9); the tone never carries the meaning alone. */}
          <dt>Authorization</dt>
          <dd data-status={status.status.authorization}>
            <StatusBadge status={status.status.authorization} />
          </dd>
          <dt>Execution</dt>
          <dd data-status={status.status.execution}>
            <StatusBadge status={status.status.execution} />
          </dd>
          <dt>Verification</dt>
          <dd data-status={status.status.verification}>
            <VerificationBadge
              words
              label={verificationLabel(
                status.status.verification,
                receipt.verification.results,
                erasedAtOf(receipt.snapshot),
              )}
              status={status.status.verification}
            />
          </dd>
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
                erasedAtOf(receipt.snapshot),
              ),
            )}
          </dd>
          {approval !== null && (
            <>
              <dt>Decision</dt>
              <dd>
                {approval.decision === "approve" ? "Approved" : "Rejected"} by{" "}
                {approverLabel(approval.approver.display_name)}, <Time at={approval.decided_at} />
              </dd>
            </>
          )}
        </dl>
        {/* The ids and the full hash, one press away at the card's end (coordinator 8113982825, 7). */}
        <details className="technical-details">
          <summary>Technical details</summary>
          <dl>
            {rows.technical.map(([label, text]) => (
              <Fragment key={label}>
                <dt>{label}</dt>
                <dd>{text}</dd>
              </Fragment>
            ))}
            <dt>Snapshot hash</dt>
            <dd data-testid="snapshot-hash">{snapshot.hash}</dd>
            {/* Only while the offer is open: once decided or lapsed, nothing is left to end (walk
                4). "Approve by" says it in sight; the exact moment stays here (C12's nit 3). */}
            {authorization.status === "PENDING" && (
              <>
                <dt title="After this time the approval request expires and the action will not run.">
                  Offer ends
                </dt>
                <dd>
                  <Time at={authorization.expires_at} exact />
                </dd>
              </>
            )}
          </dl>
        </details>
      </PlainCard>
      <PlainCard title="Proposed by the agent">
        <Content value={snapshot.content} />
      </PlainCard>
      <p>
        <Link className="go" to={`/actions/${encodeURIComponent(id)}/receipt`}>
          Receipt
        </Link>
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
      {reviewable && targetKnown(target) && (
        // What the two buttons do, once, under the facts (C12 8103041273) (walk 6, W6-6; C12 8025648459). Who runs the
        // action after Approve depends on its mode; an unknown mode names no one.
        <p className="lr-stat-hint approve-what">
          {approveMode === "managed"
            ? "Approve lets Levyrail run this version."
            : approveMode === "delegated"
              ? "Approve lets your agent run this version."
              : "Approve lets this version run."}{" "}
          Reject stops it: it will not run.
        </p>
      )}
      {reviewable && !targetKnown(target) && (
        <p role="alert">
          The target of this action cannot be shown by this page, so no decision is offered.
        </p>
      )}
      {settleable && (
        <ResolveUnknown
          draft={draft}
          onDraft={setDraft}
          onConfirm={(resolution, note) => void resolve(resolution, note)}
          busy={sending !== null}
        />
      )}
      {decidable && (
        // Web v3: one bar holds the decision and names the version Approve binds to (C12's
        // approval.html item 4); styles.css keeps it on screen.
        <div role="group" aria-label="Decision" className="decision-bar" ref={barRef}>
          <p className="decision-version" data-testid="bar-version">
            Approves version {shortHash(snapshot.hash)}
          </p>
          {checking && checkLine}
          <p className="decision-buttons">
            <button
              type="button"
              className={buttonClass("primary")}
              disabled={checking || sending !== null || confirmingCancel || confirmingReject}
              aria-busy={sending === "approve" || undefined}
              onClick={() => void decide("approve", snapshot.hash)}
            >
              <span className="lr-btn-icon" aria-hidden="true">
                {sending === "approve" ? (
                  <span className="decision-spinner" />
                ) : (
                  <Icon name="check" />
                )}
              </span>
              Approve this version
            </button>
            <button
              type="button"
              ref={rejectButton}
              className={buttonClass("secondary")}
              disabled={checking || sending !== null || confirmingCancel || confirmingReject}
              aria-busy={sending === "reject" || undefined}
              onClick={() => {
                setConfirmingReject(true);
              }}
            >
              <span className="lr-btn-icon" aria-hidden="true">
                {sending === "reject" ? <span className="decision-spinner" /> : <Icon name="x" />}
              </span>
              Reject
            </button>
          </p>
          {confirmingReject && (
            // Away from the first button, so the second click of a double click cannot confirm.
            <p
              role="alertdialog"
              aria-label="Confirm reject"
              aria-describedby="reject-question"
              // Escape is "Keep reviewing", as in any alert dialog (C12 on #2132).
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.preventDefault();
                backToReject.current = true;
                setConfirmingReject(false);
              }}
            >
              <span id="reject-question">
                Reject this version? The action will not run. This cannot be undone.
              </span>{" "}
              <button
                type="button"
                data-variant="danger"
                className={buttonClass("danger")}
                onClick={() => {
                  setConfirmingReject(false);
                  void decide("reject", snapshot.hash);
                }}
              >
                <span className="lr-btn-icon" aria-hidden="true">
                  <Icon name="x" />
                </span>
                Confirm: reject
              </button>{" "}
              <button
                type="button"
                autoFocus // the safe default takes the focus the disabled button had
                onClick={() => {
                  backToReject.current = true;
                  setConfirmingReject(false);
                }}
              >
                Keep reviewing
              </button>
            </p>
          )}
        </div>
      )}
      {!decidable && cancellable && checking && checkLine}
      {/* Cancel is rare: at the foot of the page, never beside Approve (C12 8103041273). */}
      {cancellable && !confirmingCancel && !confirmingReject && (
        <p>
          <button
            type="button"
            ref={cancelButton}
            className={buttonClass("ghost")}
            disabled={checking || sending !== null}
            onClick={() => {
              setConfirmingCancel(true);
            }}
          >
            <span className="lr-btn-icon" aria-hidden="true">
              <Icon name="ban" />
            </span>
            Cancel this action
          </button>
        </p>
      )}
      {cancellable && confirmingCancel && (
        // Away from the first button, so the second click of a double click cannot confirm.
        <p
          role="alertdialog"
          aria-label="Confirm cancel"
          aria-describedby="cancel-question"
          // Escape is "Keep the action", as in any alert dialog (C12 on #2132).
          onKeyDown={(e) => {
            if (e.key !== "Escape" || sending !== null) return;
            e.preventDefault();
            backToCancel.current = true;
            setConfirmingCancel(false);
          }}
        >
          <span id="cancel-question">
            Cancel this action? It will not run. This cannot be undone.
          </span>{" "}
          <button
            type="button"
            data-variant="danger"
            className={buttonClass("danger")}
            disabled={sending !== null}
            onClick={() => void cancel()}
          >
            <span className="lr-btn-icon" aria-hidden="true">
              <Icon name="ban" />
            </span>
            Confirm: cancel
          </button>{" "}
          <button
            type="button"
            disabled={sending !== null}
            autoFocus // the safe default takes the focus the removed button had
            onClick={() => {
              backToCancel.current = true;
              setConfirmingCancel(false);
            }}
          >
            Keep the action
          </button>
        </p>
      )}
    </article>
  );
}

/** "9f2c…e41a": the version as the bar names it; the full hash is in the action's facts. */
function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 4)}…${hash.slice(-4)}` : hash;
}

/**
 * The card look of ui/Card without its named section: a named section is a landmark, and the
 * content must not become one (walk 21, action-content-not-landmark). The h2 keeps the outline.
 */
function PlainCard({
  title,
  children,
  className = "action-card",
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`lr-card ${className}`}>
      <div className="lr-card-head">
        <h2 className="lr-card-title">{title}</h2>
      </div>
      <div className="lr-card-body">{children}</div>
    </div>
  );
}

/**
 * The target's rows in sight and under "Technical details". The site's name leads; its id and
 * the post go to the end. Without a public host the id is the only name of the site, so it stays
 * in sight (R10-F2).
 */
function splitTechnical(all: readonly (readonly [string, string])[]): {
  shown: readonly (readonly [string, string])[];
  technical: readonly (readonly [string, string])[];
} {
  const named = all.some(([label]) => label === "Site");
  const isTechnical = (label: string) => label === "Post" || (named && label === "Site id");
  return {
    shown: all.filter(([label]) => !isTechnical(label)),
    technical: all.filter(([label]) => isTechnical(label)),
  };
}

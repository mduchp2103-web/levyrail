import {
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { actionTypeWords } from "./action-type-words.js";
import { isDefiniteRefusal } from "./api.js";
import type {
  BudgetBlock,
  BudgetDecisionsApi,
  HeldCost,
  OpenBudget,
  SettleRequest,
} from "./budget-decisions.js";
import { formatMicros } from "./money.js";
import { LoadFailed } from "./PageState.js";
import { NOTE_MAX, checkNote } from "./resolution.js";
import { Link } from "./router.js";
import { isSandboxFlag } from "./SandboxNote.js";
import { Badge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import { utcText } from "./ui/Time.js";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "not_owner" }
  | { readonly kind: "ready"; readonly open: OpenBudget };

type Decision = SettleRequest["decision"];
type Asking =
  | { readonly kind: "settle"; readonly cost: HeldCost; readonly decision: Decision }
  | { readonly kind: "clear"; readonly block: BudgetBlock };

const amount = (micros: string, currency: string) =>
  `${formatMicros(micros) ?? "not a valid amount"} ${currency}`;

/** Why a cost still waits (§4.4a). A word this page does not know shows as it is. */
const HELD_WHY: Readonly<Record<string, string>> = {
  no_cost_reported: "No cost was reported for it.",
  usage_held_elsewhere:
    "A cost was reported, but the same usage is already counted for another action.",
};
function heldWhy({ reason, metered }: HeldCost): string {
  if (reason === "no_cost_reported" && metered !== null)
    return "Part of its cost was reported, the rest was not.";
  return (Object.hasOwn(HELD_WHY, reason) && HELD_WHY[reason]) || `Reason: ${reason}.`;
}

/** What the decision does with the amount (ADR-004d §2.4), said before the person decides. */
function settleMeaning({ metered, held_micros, currency }: HeldCost, decision: Decision) {
  const reported = metered === null ? null : amount(metered.amount_micros, metered.currency);
  if (decision === "not_charged")
    return reported === null
      ? "The hold is released and nothing is counted as spent."
      : `The ${reported} already reported stays spent. The rest was not charged, and its hold is released.`;
  return reported === null
    ? `${amount(held_micros, currency)}, the held amount, is counted as spent.`
    : `The held amount, ${amount(held_micros, currency)}, is counted as spent in all, or the ${reported} already reported when that is more.`;
}
const DECISION: Readonly<Record<Decision, string>> = {
  not_charged: "It was not charged",
  charged_at_cap: "Count the held amount",
};

/** No answer: the decision may have been stored (hard rule 5), so the list is read, not re-sent. */
const NO_ANSWER =
  "No answer came back, so it is not known whether this was saved. The list was read again to show what still waits.";
function refusal(err: unknown): string {
  if (!isDefiniteRefusal(err)) return NO_ANSWER;
  switch (err.problem.code) {
    case "cost_already_settled":
      return "Not saved: this cost was settled first by another decision, a report or a release.";
    case "execution_open":
      return "Not saved: this action is still open, so its cost may still be reported. Try again later.";
    case "insufficient_role":
      return "Not saved: only an owner can decide this.";
    case "not_found":
      return "Not saved: this no longer waits for a decision.";
    default:
      return "Could not be saved. Reload the page and try again.";
  }
}

/**
 * What waits for an owner (ADR-004d §2): the blocks in force with their cause, and the costs that
 * stay held because none was reported. Two decisions, each with a note and each said in full before
 * it is stored. An owner only: the server decides who that is, and anyone else sees no card.
 */
export function BudgetDecisions({
  api,
  onChanged,
}: {
  api: BudgetDecisionsApi;
  /** A decision was stored, or may have been: the figures above are read again. */
  onChanged: () => void;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const [more, setMore] = useState<"idle" | "busy" | "failed">("idle");
  const heading = useRef<HTMLHeadingElement>(null);
  const [focusHeading, setFocusHeading] = useState(false);
  const latest = useRef(0);

  const read = useCallback(() => {
    const mine = ++latest.current;
    setMore("idle");
    api.getOpenBudget().then(
      (open) => {
        if (mine === latest.current) setState({ kind: "ready", open });
      },
      (err: unknown) => {
        if (mine !== latest.current) return;
        const role = isDefiniteRefusal(err) && err.problem.code === "insufficient_role";
        setState({ kind: role ? "not_owner" : "failed" });
      },
    );
  }, [api]);
  useEffect(() => {
    read();
    return () => {
      latest.current++;
    };
  }, [read]);
  // The question goes away with its buttons: the card's heading takes the focus in the same draw.
  useLayoutEffect(() => {
    if (!focusHeading) return;
    heading.current?.focus();
    setFocusHeading(false);
  }, [focusHeading]);

  if (state.kind === "loading" || state.kind === "not_owner") return null;

  function next(open: OpenBudget) {
    if (open.next_cursor === null || more === "busy") return;
    const mine = latest.current;
    setMore("busy");
    api.getOpenBudget(open.next_cursor).then(
      (page) => {
        if (mine !== latest.current) return;
        const known = new Set(open.held.map((h) => h.operation_id));
        const held = [...open.held, ...page.held.filter((h) => !known.has(h.operation_id))];
        setState({ kind: "ready", open: { ...page, held } });
        setMore("idle");
      },
      () => {
        if (mine === latest.current) setMore("failed");
      },
    );
  }

  async function decide(what: Asking, note: string) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      let text: string;
      if (what.kind === "settle") {
        await api.settleHeldCost(what.cost.operation_id, { decision: what.decision, note });
        text = "Saved. This cost no longer waits.";
      } else {
        const { budget_open } = await api.clearBudgetBlock(what.block.block_id, { note });
        text = budget_open
          ? "Block cleared. This budget accepts proposals again, within what is left of it."
          : "Block cleared. Another block of the same budget still stands, so proposals stay refused.";
      }
      setMessage({ error: false, text });
    } catch (err) {
      setMessage({ error: true, text: refusal(err) });
    } finally {
      setBusy(false);
      setAsking(null);
      setFocusHeading(true);
      read();
      onChanged();
    }
  }
  const ask = (what: Asking) => () => {
    if (busy) return;
    setMessage(null);
    setAsking(what);
  };

  return (
    <section aria-labelledby="budget-waiting" className="lr-card budget-waiting">
      <h2 id="budget-waiting" tabIndex={-1} ref={heading}>
        Waiting for an owner
      </h2>
      {message !== null && <p role={message.error ? "alert" : "status"}>{message.text}</p>}
      {state.kind === "failed" ? (
        <LoadFailed onRetry={read}>Could not read what waits for an owner.</LoadFailed>
      ) : asking !== null ? (
        <Ask
          asking={asking}
          busy={busy}
          onConfirm={(note) => void decide(asking, note)}
          onCancel={() => {
            setAsking(null);
            setFocusHeading(true);
          }}
        />
      ) : (
        <>
          {state.open.blocks.length === 0 && state.open.held.length === 0 && (
            <p>Nothing waits: no budget is blocked and no cost is held without a report.</p>
          )}
          {state.open.blocks.length > 0 && (
            <>
              <h3>Blocked budgets</h3>
              <ul role="list" className="budget-waiting-list">
                {state.open.blocks.map((b) => (
                  <li key={b.block_id}>
                    <p>
                      <Badge tone="danger">Blocked</Badge> <Budgets {...b} /> since{" "}
                      {utcText(b.since)}.
                    </p>
                    <p>
                      {b.reason === "overage"
                        ? "A reported cost was more than the amount held for it."
                        : `Reason: ${b.reason}.`}{" "}
                      <Cause actionId={b.action_id} operationId={b.operation_id} />
                    </p>
                    <Button onClick={ask({ kind: "clear", block: b })}>Clear this block</Button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {state.open.held.length > 0 && (
            <>
              <h3>Held costs</h3>
              <ul role="list" className="budget-waiting-list">
                {state.open.held.map((h) => (
                  <li key={h.operation_id}>
                    <CostFacts cost={h} />
                    <p className="budget-waiting-actions">
                      {(["not_charged", "charged_at_cap"] as const).map((decision) => (
                        <Button key={decision} onClick={ask({ kind: "settle", cost: h, decision })}>
                          {DECISION[decision]}
                        </Button>
                      ))}
                    </p>
                  </li>
                ))}
              </ul>
            </>
          )}
          {more === "failed" && (
            <LoadFailed
              onRetry={() => {
                next(state.open);
              }}
            >
              Could not read more, so this list is not complete.
            </LoadFailed>
          )}
          {state.open.next_cursor !== null && more !== "failed" && (
            <Button
              loading={more === "busy"}
              onClick={() => {
                next(state.open);
              }}
            >
              Show more held costs
            </Button>
          )}
        </>
      )}
    </section>
  );
}

function Budgets({ currency, sandbox }: { currency: string; sandbox: boolean }) {
  return (
    <>
      The {isSandboxFlag(sandbox) && "sandbox "}budget in {currency}
    </>
  );
}

function Cause({ actionId, operationId }: { actionId: string | null; operationId: string | null }) {
  if (actionId !== null)
    return (
      <Link className="go" to={`/actions/${encodeURIComponent(actionId)}`}>
        Open the action that caused it
      </Link>
    );
  return operationId === null ? (
    <>What caused it was not recorded.</>
  ) : (
    <>
      Caused by the generation step <code>{operationId}</code>.
    </>
  );
}

/** The held amount and what was reported are two values and each keeps its word (hard rule 7). */
function CostFacts({ cost: h }: { cost: HeldCost }) {
  return (
    <>
      <p>
        <strong>
          {h.action_id === null ? "A generation step" : actionTypeWords(h.action_type ?? "")}
        </strong>
        , held since {utcText(h.since)}, on the {isSandboxFlag(h.sandbox) && "sandbox "}budget.{" "}
        {h.action_id !== null && (
          <Link className="go" to={`/actions/${encodeURIComponent(h.action_id)}`}>
            Open the action
          </Link>
        )}
      </p>
      <p>{heldWhy(h)}</p>
      <dl className="budget-figures">
        <div>
          <dt>Held (an estimate, not a cost)</dt>
          <dd>{amount(h.held_micros, h.currency)}</dd>
        </div>
        <div>
          <dt>Reported so far</dt>
          <dd>
            {h.metered === null
              ? "Nothing yet"
              : amount(h.metered.amount_micros, h.metered.currency)}
          </dd>
        </div>
      </dl>
    </>
  );
}

/** The decision in full, with its note, before anything is stored. */
function Ask({
  asking,
  busy,
  onConfirm,
  onCancel,
}: {
  asking: Asking;
  busy: boolean;
  onConfirm: (note: string) => void;
  onCancel: () => void;
}) {
  const [note, setNote] = useState("");
  const checked = checkNote(note);
  function submit(e: SyntheticEvent) {
    e.preventDefault();
    if (checked.ok && !busy) onConfirm(checked.note);
  }
  const clear = asking.kind === "clear";
  return (
    <form aria-labelledby="budget-ask" onSubmit={submit}>
      <h3 id="budget-ask">{clear ? "Clear this block?" : `${DECISION[asking.decision]}?`}</h3>
      {clear ? (
        <>
          <p>
            <Budgets {...asking.block} />, blocked since {utcText(asking.block.since)}.
          </p>
          <p>
            This clears this block only. It changes no amount and no limit: the next proposal can
            still be refused when too little is left, and the next cost above its held amount blocks
            the budget again.
          </p>
        </>
      ) : (
        <>
          <CostFacts cost={asking.cost} />
          <p>{settleMeaning(asking.cost, asking.decision)}</p>
          <p>It cannot be changed to the other decision afterwards.</p>
        </>
      )}
      <label>
        Note (why, at most {NOTE_MAX} characters). It is stored with your account and the time.
        <textarea
          autoFocus
          rows={3}
          value={note}
          disabled={busy}
          onChange={(e) => {
            setNote(e.target.value);
          }}
        />
      </label>
      {note !== "" && !checked.ok && <p role="alert">{checked.why}</p>}
      <p className="budget-waiting-actions">
        <Button type="submit" variant="primary" loading={busy} disabled={!checked.ok}>
          {clear ? "Clear the block" : "Save this decision"}
        </Button>
        <Button
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          Cancel
        </Button>
      </p>
    </form>
  );
}

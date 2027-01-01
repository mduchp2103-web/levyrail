import { type SyntheticEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import type { BudgetApi, BudgetStatus } from "./budget.js";
import { BudgetDecisions } from "./BudgetDecisions.js";
import type { BudgetDecisionsApi } from "./budget-decisions.js";
import { formatMicros, formatMicrosToCents } from "./money.js";
import { Loading, LoadFailed } from "./PageState.js";
import { EmptyState } from "./EmptyState.js";
import "./budget.css";
import { SpendMeter } from "./v3/charts.js";
import { utcText } from "./ui/Time.js";

type State =
  | { readonly kind: "loading" | "failed" | "missing" | "needs_currency" }
  | { readonly kind: "ready"; readonly budget: BudgetStatus };

/** An ISO 4217-style code as the API sends it; anything else is not sent as a currency. */
const CURRENCY = /^[A-Z]{3}$/; // the contract's Currency (packages/contracts/src/api/common.ts)

/**
 * What is left of the budget of this workspace (api-spec §4.4, ADR-007 §2.7). Amounts are exact
 * integer micro-units turned into text (hard rule 1), never a `number`. "Spent" is what has been
 * metered; "held" is what actions still in flight have reserved. A held amount is not spent and is
 * not zero either, so each has its own line (hard rule 7). Only "available" can be below zero.
 */
export function Budget({ api }: { api: BudgetApi & Partial<BudgetDecisionsApi> }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [currency, setCurrency] = useState("");
  // The currency the person chose, so "Try again" reads the same budget (never falls back).
  const chosen = useRef<string | undefined>(undefined);
  const latest = useRef(0);

  const read = useCallback(
    (code?: string) => {
      const mine = ++latest.current;
      setState({ kind: "loading" }); // no figures of an earlier read while this one is in flight
      return api.getBudget(code).then(
        (budget) => {
          if (mine === latest.current) setState({ kind: "ready", budget });
        },
        (err: unknown) => {
          if (mine !== latest.current) return;
          if (isDefiniteRefusal(err) && err.problem.code === "not_found")
            setState({ kind: "missing" });
          else if (isDefiniteRefusal(err) && err.problem.code === "validation_failed")
            setState({ kind: "needs_currency" });
          else setState({ kind: "failed" });
        },
      );
    },
    [api],
  );
  useEffect(() => {
    void read();
  }, [read]);

  const decisions = useMemo(() => {
    const { getOpenBudget, settleHeldCost, clearBudgetBlock } = api;
    return getOpenBudget && settleHeldCost && clearBudgetBlock
      ? { getOpenBudget, settleHeldCost, clearBudgetBlock }
      : undefined;
  }, [api]);

  function choose(e: SyntheticEvent) {
    e.preventDefault();
    chosen.current = currency.trim().toUpperCase();
    void read(chosen.current);
  }

  return (
    <section>
      <h1>Budget</h1>
      {state.kind === "loading" && <Loading>Loading the budget…</Loading>}
      {state.kind === "failed" && (
        <LoadFailed onRetry={() => void read(chosen.current)}>
          Could not read the budget, so nothing is known about what is left.
        </LoadFailed>
      )}
      {state.kind === "missing" && (
        <EmptyState>
          <p>No budget found for this workspace in this currency.</p>
        </EmptyState>
      )}
      {(state.kind === "needs_currency" ||
        (state.kind === "missing" && chosen.current !== undefined)) && (
        <form onSubmit={choose}>
          <p>
            {state.kind === "missing"
              ? `There is no ${chosen.current ?? ""} budget. Choose another currency.`
              : "This workspace has more than one budget. Choose the currency to read."}
          </p>
          <label>
            Currency
            <input
              value={currency}
              required
              onChange={(e) => {
                setCurrency(e.target.value);
              }}
            />
          </label>
          <button type="submit" disabled={!CURRENCY.test(currency.trim().toUpperCase())}>
            Show this budget
          </button>
        </form>
      )}
      {state.kind === "ready" && <Figures budget={state.budget} />}
      {/* ADR-004d: what only an owner can settle, over every budget of the workspace. */}
      {decisions !== undefined && (
        <BudgetDecisions api={decisions} onChanged={() => void read(chosen.current)} />
      )}
    </section>
  );
}

function Figures({ budget }: { budget: BudgetStatus }) {
  const amounts = [
    ["Limit", budget.limit_micros],
    ["Spent (metered so far)", budget.spent_micros],
    ["Held (reserved by actions in flight, not spent)", budget.held_micros],
    ["Available", budget.available_micros],
  ] as const;
  const over = /^-/.test(budget.available_micros);
  return (
    <>
      {budget.blocked && (
        <p role="alert">
          New proposals are refused for this budget
          {budget.blocked_reason === null ? "." : `: ${budget.blocked_reason}.`}
        </p>
      )}
      <div className="lr-card budget-card">
        {/* What is left, large, to the cent and never above the exact amount; the exact amounts
            stay in the rows below (web-v3, coordinator 8113982825 item 1; hard rule 1). */}
        <Headline budget={budget} />
        <p className="budget-period">
          Period {utcText(budget.period.start)} to {utcText(budget.period.end)}, currency{" "}
          {budget.currency}.
        </p>
        {/* Spent and held against the limit, drawn; the figures below are its words (web-v3). */}
        {[budget.limit_micros, budget.spent_micros, budget.held_micros].every((m) =>
          /^\d+$/.test(m),
        ) && (
          <>
            <SpendMeter
              spent={BigInt(budget.spent_micros)}
              held={BigInt(budget.held_micros)}
              limit={BigInt(budget.limit_micros)}
            />
            <p className="budget-legend" aria-hidden="true">
              <span className="budget-key budget-key--spent" /> Spent{" "}
              <span className="budget-key budget-key--held" /> Held
            </p>
          </>
        )}
        <dl data-testid="budget" className="budget-figures">
          {amounts.map(([label, micros]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {formatMicros(micros) ?? "not a valid amount"} {budget.currency}
              </dd>
            </div>
          ))}
        </dl>
      </div>
      {over && (
        <p role="alert">
          The budget is overdrawn: a reported cost went past the limit. Nothing new is accepted
          until the period ends or the limit is raised.
        </p>
      )}
      <p className="budget-note">
        A cost that is still pending is not zero: it stays in the held line until it is reported.
        Amounts are exact, to the millionth.
      </p>
    </>
  );
}

/**
 * The card's head: what is left to the cent (rounded down, so it never reads higher than it is)
 * and "<spent> of <limit> <currency> spent" (spent rounded up, the limit down). Nothing is drawn
 * from an amount that is not one: the rows below then say "not a valid amount".
 */
function Headline({ budget }: { budget: BudgetStatus }) {
  // Overdrawn, the headline says by how much, rounded up, never a negative "left" (C7 N1).
  const over = budget.available_micros.startsWith("-");
  const left = over
    ? formatMicrosToCents(budget.available_micros.slice(1), "up")
    : formatMicrosToCents(budget.available_micros, "down");
  const spent = formatMicrosToCents(budget.spent_micros, "up");
  const limit = formatMicrosToCents(budget.limit_micros, "down");
  if (left === null || spent === null || limit === null) return null;
  return (
    <div className="budget-headline">
      <p className="budget-left">
        <span className="budget-left-amount">{left}</span> {budget.currency}{" "}
        {over ? "over the limit" : "left"}
      </p>
      <p className="budget-spent-of">
        {spent} of {limit} {budget.currency} spent
      </p>
    </div>
  );
}

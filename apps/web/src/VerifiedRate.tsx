import { useEffect, useRef, useState } from "react";
import { PageHeader } from "./ui/PageHeader.js";
import { EmptyState } from "./EmptyState.js";
import { LoadFailed, Loading } from "./PageState.js";
import { Card } from "./ui/Card.js";
import { type Column, Table } from "./ui/Table.js";
import "./verified-rate.css";
import { CLASSES, MIN_FINISHED, type AgentRate, type RateClass } from "./verified-rate.js";
import type { VerifiedRateApi, VerifiedRates } from "./verified-rate.js";

export type { VerifiedRateApi } from "./verified-rate.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The periods offered; 30 days is the API's own default (§4.18). */
export const PERIODS = [7, 30, 90] as const;
type Period = (typeof PERIODS)[number];
const isPeriod = (x: number): x is Period => (PERIODS as readonly number[]).includes(x);

/** Each class in plain words (ADR-016 §2.1), in the order the breakdown shows them. */
const LABELS: Record<RateClass, string> = {
  verified: "Verified",
  verification_failed: "Verification failed",
  execution_failed: "Execution failed",
  unknown: "Outcome unknown",
  not_checked: "Not checked",
  pending: "Still in progress",
  denied_by_policy: "Denied by policy",
  rejected: "Rejected by a person",
  invalidated: "Invalidated before dispatch",
  lapsed: "Lapsed without a decision",
};
const ORDER: readonly RateClass[] = [
  "verified",
  "verification_failed",
  "execution_failed",
  "unknown",
  "not_checked",
  "pending",
  "denied_by_policy",
  "rejected",
  "invalidated",
  "lapsed",
];
// Every class is labelled and shown once: a class added to CLASSES fails here, not silently.
if (ORDER.length !== CLASSES.length || !CLASSES.every((c) => ORDER.includes(c)))
  throw new Error("verified rate: every class needs a place in the breakdown");

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The rate in words, always with its denominator and window, never a bare percentage
 * (ADR-016 §2.6).
 */
export function rateLine(a: AgentRate, days: number): string {
  const period = `last ${days} days`;
  // Not checked counts against the rate; its count stands beside it, so the reason is seen
  // without opening anything (ADR-016 §2.3).
  const unchecked = a.not_checked > 0 ? ` · ${a.not_checked} not checked` : "";
  if (a.verified_rate_bp === null)
    return `Not enough data · ${plural(a.finished, "finished action", "finished actions")} in the ${period}; the rate needs at least ${MIN_FINISHED}${unchecked}`;
  return `${a.verified} of ${plural(a.finished, "finished action", "finished actions")} verified · ${period}${unchecked}`;
}

const nameOf = (a: AgentRate) => (a.agent_name === "" ? "(no name)" : a.agent_name);

/** Everything shown, tied to the API (the session) it came from: a new session starts afresh. */
interface View {
  readonly api: VerifiedRateApi;
  readonly days: Period;
  readonly load: "loading" | "ready" | "failed";
  /** The last answer and the period it was asked for; kept while another period loads. */
  readonly shown: { readonly rates: VerifiedRates; readonly days: Period } | null;
}
/** The table's columns; the rate line names the period the rows were read for. */
const columns = (days: number): readonly Column<AgentRate>[] => [
  { key: "agent", header: "Agent", cell: nameOf },
  {
    key: "rate",
    header: "Verified rate",
    // The served rate drawn as a small bar beside its words (web-v3, coordinator 8113982825
    // item 3); the words stay the rate's only text (ADR-016 §2.6: never a bare percentage).
    cell: (a) => (
      <span className="vr-rate">
        {a.verified_rate_bp !== null && (
          <span className="vr-rate-bar" aria-hidden="true">
            <span
              style={{
                width: `${String(Math.min(10000, Math.max(0, a.verified_rate_bp)) / 100)}%`,
              }}
            />
          </span>
        )}
        <span>{rateLine(a, days)}</span>
      </span>
    ),
  },
  {
    key: "all",
    header: "All outcomes",
    cell: (a) => (
      <details>
        <summary aria-label={`${plural(a.proposed, "action", "actions")} proposed by ${nameOf(a)}`}>
          {plural(a.proposed, "action", "actions")} proposed
        </summary>
        <dl>
          {ORDER.map((c) => (
            <div key={c}>
              <dt>{LABELS[c]}</dt>
              <dd>{a[c]}</dd>
            </div>
          ))}
          <div>
            <dt>Sandbox (not counted)</dt>
            <dd>{a.sandbox}</dd>
          </div>
        </dl>
      </details>
    ),
  },
];

const fresh = (api: VerifiedRateApi): View => ({ api, days: 30, load: "loading", shown: null });

/**
 * Each agent's verified rate on the private dashboard (ADR-016). Only `verified` counts as good
 * (hard rule 6); the controls refusing an action never count against an agent. The rate is never
 * called a score or a rating, and the page says it is no guarantee (§2.6, rule 10).
 */
export function VerifiedRate({
  api,
  now = () => new Date(),
}: {
  api: VerifiedRateApi;
  now?: () => Date;
}) {
  const [view, setView] = useState(() => fresh(api));
  // Another session (org): nothing of the old one is shown, not even for one frame.
  const v = view.api === api ? view : fresh(api);
  if (view.api !== api) setView(v);
  // Only the latest read may answer: a slower answer for an earlier period is dropped.
  const asked = useRef(0);

  const read = (days: Period) => {
    const id = ++asked.current;
    // Whole seconds: the window is echoed back and compared, and §4.18 writes instants in seconds.
    const until = new Date(Math.floor(now().getTime() / 1000) * 1000);
    const since = new Date(until.getTime() - days * DAY_MS);
    setView((s) => (s.api === api ? { ...s, days, load: "loading" } : s));
    api.verifiedRates({ since, until }).then(
      (rates) => {
        if (id === asked.current)
          setView((s) => (s.api === api ? { ...s, load: "ready", shown: { rates, days } } : s));
      },
      () => {
        if (id === asked.current)
          setView((s) => (s.api === api ? { ...s, load: "failed", shown: null } : s));
      },
    );
  };
  useEffect(() => {
    read(30); // one read per session (api)
    return () => {
      asked.current += 1; // an answer after the session changed is dropped
    };
  }, [api]);

  const agents = v.shown?.rates.agents ?? [];
  const shownDays = v.shown?.days ?? v.days;
  return (
    <section className="verified-rate-page">
      <PageHeader title="Verified rate" titleId="verified-rate-title" />
      <div className="verified-rate-intro">
        {/* One sentence up front, the rest word for word one press away; the claim it is not
            stays in view (web-v3, coordinator 8113982825 item 3). */}
        <p className="v3-lead">
          For each agent: how many of its finished actions an independent read confirmed.
        </p>
        <details className="v3-more">
          <summary>How the rate is counted</summary>
          <p>
            Denied, rejected, invalidated and lapsed actions are the controls working and do not
            count against an agent; actions still in progress and sandbox actions are not counted.
            Not checked and unknown outcomes count as not verified.
          </p>
        </details>
        <p>This is not a guarantee, a certification or a compliance claim.</p>
      </div>
      <Card
        title="Agents"
        padding="flush"
        actions={
          <label>
            Period{" "}
            <select
              value={v.days}
              onChange={(e) => {
                const days = Number(e.target.value);
                if (isPeriod(days)) read(days);
              }}
            >
              {PERIODS.map((d) => (
                <option key={d} value={d}>
                  Last {d} days
                </option>
              ))}
            </select>
          </label>
        }
      >
        {/* A first read shows "Loading…"; a later one keeps the table, marked busy, in place. */}
        {v.load === "loading" && v.shown === null && <Loading />}
        {v.load === "failed" && (
          <LoadFailed
            onRetry={() => {
              read(v.days);
            }}
          >
            Could not load the verified rates.
          </LoadFailed>
        )}
        {v.shown !== null && agents.length === 0 && (
          <EmptyState>
            <p>This organization has no agents yet.</p>
            <p>An agent appears here once it has a key.</p>
          </EmptyState>
        )}
        {v.shown !== null && agents.length > 0 && (
          // On a phone each row is a block, each value under its column's name (ui/Table stack); a
          // later read keeps the rows in place, marked busy and dimmed.
          <Table
            caption="Verified rate by agent"
            captionHidden
            stack
            busy={v.load === "loading"}
            columns={columns(shownDays)}
            rows={agents}
            rowKey={(a) => a.agent_id}
          />
        )}
      </Card>
    </section>
  );
}

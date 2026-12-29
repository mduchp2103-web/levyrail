import { CLIENT_REPORT_PATH, REPORT_PATH } from "./report-path.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { absoluteUtc } from "./ui/Time.js";
import { PageHeader } from "./ui/PageHeader.js";
import { ApiProblem } from "./api.js";
import { BrandingSettings } from "./BrandingSettings.js";
import type { BrandingApi } from "./branding.js";
import { formatMicros } from "./money.js";
import type { MonthlyReport, ReportApi, ReportRow } from "./report.js";
import { Link } from "./router.js";
import { EmptyState } from "./EmptyState.js";
import { Loading, LoadFailed } from "./PageState.js";
import type { MemberRole } from "./members.js";
import { EXPORT_ROLES, type ReportExportApi } from "./report-export.js";
import { ReportExport } from "./ReportExport.js";
import { Badge, StatusBadge, type Tone } from "./ui/Badge.js";
import { Card } from "./ui/Card.js";
import { StatCard } from "./ui/StatCard.js";
import { type Column, Table } from "./ui/Table.js";
import "./report.css";
import { BUDGETS_PATH } from "./routes.js";

type State =
  | { readonly kind: "loading" | "failed" | "bad-month" }
  | { readonly kind: "ready"; readonly report: MonthlyReport };

/** An amount as text, never a `number` (hard rule 1); an unreadable one says so. */
export const money = (micros: string, currency: string) =>
  `${formatMicros(micros) ?? "unreadable amount"} ${currency}`;

/**
 * A row's cost as its amount and what kind of amount it is: "pending" and "none" have no kind. A
 * cost that is not known yet is "pending", never 0 (hard rule 7).
 */
export function rowCostParts(cost: ReportRow["cost"]): {
  readonly amount: string;
  readonly kind: string | null;
} {
  if (cost.state === "pending") return { amount: "pending", kind: null };
  if (cost.state === "not_applicable" || cost.amount === null)
    return { amount: "none", kind: null };
  const { amount_micros, currency, self_reported_micros } = cost.amount;
  const amount = money(amount_micros, currency);
  if (cost.state === "reconciled") return { amount, kind: "checked against a provider's bill" };
  return self_reported_micros === "0"
    ? { amount, kind: "metered" }
    : { amount, kind: `metered (${money(self_reported_micros, currency)} self-reported)` };
}

/** An amount beside actions whose cost is not known yet never reads as the whole (hard rule 7). */
export const withPending = (amount: string, pending: number) =>
  pending > 0 ? `${amount} + ${String(pending)} pending` : amount;

/**
 * The verified share of the successes, rounded down so it never reads higher than it is: 199 of
 * 200 is 99 %, not 100 %.
 */
export function verifiedShare(verified: number, succeeded: number): string {
  if (succeeded === 0) return "no action succeeded";
  return `${String(Math.floor((verified * 100) / succeeded))} % of the successful actions`;
}

/** The cost table's columns: checked and metered are apart, neither part of the other. */
const COST_COLUMNS = [
  "Currency",
  "Checked against a provider's bill",
  "Metered, not yet checked",
  "of the metered: self-reported",
  "of the metered: not self-reported",
  "Actions with cost still pending",
] as const;

/** "2026-12-03T10:00:00Z" → "2026-12-03 10:00"; anything else is shown as given. */
const minuteOf = (iso: string) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  return m === null ? iso : `${m[1] ?? ""} ${m[2] ?? ""}`;
};

/** Only an independent read is green (the app's rule for evidence); observed is info. */
const EVIDENCE_TONES: Readonly<Record<NonNullable<ReportRow["evidence_level"]>, Tone>> = {
  verified: "success",
  observed: "info",
  self_reported: "neutral",
};

/** The approval's words (ADR-027 §7.2 item 1); A2's two end states say the action did not run. */
const APPROVAL_WORDS: Readonly<Record<NonNullable<ReportRow["approval"]>, string>> = {
  approved: "approved",
  refused: "refused",
  waiting: "waiting",
  invalidated: "invalidated: changed, so it did not run",
  expired: "expired: not run in time",
};

/**
 * What Levyrail's own read of the target found (ADR-027 §7.2 item 2), beside the outcome, never
 * merged into it. A read that did not match is the danger tone; an older answer without the field
 * says so rather than guess.
 */
const READ_BACK: Readonly<
  Record<NonNullable<ReportRow["verification"]>, { words: string; tone: Tone }>
> = {
  VERIFIED: { words: "matched", tone: "success" },
  FAILED: { words: "did not match", tone: "danger" },
  UNKNOWN: { words: "unclear: a person reviews it", tone: "warning" },
  NOT_CHECKED: { words: "not checked", tone: "neutral" },
};

/** What the policy decided, in words, not its codes (C12 on #1714), in the past tense of the
    template review's words (C9 on #1731); an unknown code shows as is. */
const POLICY_WORDS: Readonly<Record<string, string>> = {
  ALLOW: "Allowed",
  DENY: "Refused",
  REQUIRE_APPROVAL: "Asked a person",
};

/** One action per row; on a phone each row is a block, each value under its column's name. */
const ROW_COLUMNS: readonly Column<ReportRow>[] = [
  {
    key: "created",
    header: "Created (UTC)",
    cell: (r) => (
      <time dateTime={r.created_at} title={r.created_at}>
        {minuteOf(r.created_at)}
      </time>
    ),
  },
  {
    key: "type",
    header: "Action",
    cell: (r) => (
      <Link className="go" to={`/actions/${encodeURIComponent(r.action_id)}`}>
        <span className="report-oneline">{r.type}</span>
      </Link>
    ),
  },
  {
    key: "target",
    header: "Target",
    cell: (r) => <span className="report-oneline">{r.target ?? "none"}</span>,
  },
  {
    key: "agent",
    header: "Agent",
    cell: (r) => r.agent_name,
  },
  {
    key: "policy",
    header: "Policy",
    // One line: "Asked a person" wrapped in the narrow column at 1440 (C12 nit on #1754).
    cell: (r) => (
      <span className="report-policy">{POLICY_WORDS[r.policy_decision] ?? r.policy_decision}</span>
    ),
  },
  {
    key: "approval",
    header: "Approval",
    cell: (r) => (r.approval === null ? "not needed" : APPROVAL_WORDS[r.approval]),
  },
  {
    key: "outcome",
    header: "Outcome",
    cell: (r) => (
      <>
        {r.outcome === null ? "not ended" : <StatusBadge status={r.outcome} />}
        {r.settled_by_customer && " (settled by the customer, self-reported)"}
      </>
    ),
  },
  {
    key: "evidence",
    header: "Evidence",
    cell: (r) =>
      r.evidence_level === null ? (
        "none"
      ) : (
        <Badge tone={EVIDENCE_TONES[r.evidence_level]}>{r.evidence_level.replace("_", "-")}</Badge>
      ),
  },
  {
    key: "read-back",
    header: "Read-back",
    cell: (r) => {
      if (r.verification === undefined) return "not given";
      const { words, tone } = READ_BACK[r.verification];
      return <Badge tone={tone}>{words}</Badge>;
    },
  },
  {
    key: "cost",
    header: "Cost",
    align: "end",
    // The amount on its line, its kind under it; the cell reads as rowCost(), word for word.
    cell: (r) => {
      const { amount, kind } = rowCostParts(r.cost);
      return (
        <>
          <span className="report-amount">{amount}</span>
          {kind !== null && (
            <span className="report-sub">
              <span className="lr-visually-hidden">, </span>
              {kind}
            </span>
          )}
        </>
      );
    },
  },
];

export function rowCost(cost: ReportRow["cost"]): string {
  const { amount, kind } = rowCostParts(cost);
  return kind === null ? amount : `${amount}, ${kind}`;
}

export const COUNTS: readonly (readonly [
  keyof Omit<
    MonthlyReport["totals"],
    "succeeded_by_evidence" | "invalidated" | "expired" | "verification_failed"
  >,
  string,
])[] = [
  ["proposed", "Proposed"],
  ["approved_by_person", "Approved by a person"],
  ["refused_by_person", "Refused by a person"],
  ["refused_by_policy", "Refused by policy"],
  ["succeeded", "Succeeded"],
  ["failed", "Failed"],
  ["unknown", "Outcome unknown"],
  ["in_progress", "In progress"],
];

/** ADR-027 §7.2 item 3: shown only when the server gives them, never as an invented 0. */
export const STATE_COUNTS: readonly (readonly [
  "invalidated" | "expired" | "verification_failed",
  string,
])[] = [
  // The monthly mail's words (C9 8114418595 §2): the dashboard says what the mail says.
  ["invalidated", "Did not run, because it changed"],
  ["expired", "Did not run in time"],
  ["verification_failed", "Levyrail's check did not find what was declared"],
];

/**
 * `/reports`: one month in UTC (api-spec §4.12). Every figure is the database's; the page adds
 * nothing up. Self-reported figures (what the customer's side said) stay apart from what Levyrail
 * measured or checked against a provider's bill, and x402 payments are never added to a cost.
 */
/** `?month=` of the address at `path`, when it is one of the months offered; else none. */
export function monthOf(months: readonly string[], path: string = REPORT_PATH): string | undefined {
  if (window.location.pathname !== path) return undefined;
  const m = new URLSearchParams(window.location.search).get("month");
  return m !== null && months.includes(m) ? m : undefined;
}

/** `path` for `month`: this month is the bare address, any other carries `?month=`. */
export const monthPath = (path: string, month: string, current: string): string =>
  month === current ? path : `${path}?${new URLSearchParams({ month }).toString()}`;

/** A month change is no new history step; only at `path`. */
export function keepMonth(month: string, current: string, path: string = REPORT_PATH): void {
  const { pathname, search, hash } = window.location;
  if (pathname !== path) return;
  const next = monthPath("", month, current);
  if (next !== search)
    window.history.replaceState(window.history.state, "", pathname + next + hash);
}

/** The current UTC month and the 11 before it, newest first (F3 spec §2: a list of the last 12). */
export function lastMonths(now: Date): string[] {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return Array.from({ length: 12 }, (_, k) => {
    const d = new Date(Date.UTC(year, month - k, 1));
    return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export function Report({
  api,
  branding,
  now = () => new Date(),
  exporter,
}: {
  api: ReportApi;
  /**
   * The CSV export (ADR-027 §3.5) and the role of the person: the button is shown to an admin
   * and an owner only, and the server still decides. Left out, or role not known: no button.
   */
  exporter?: { readonly api: ReportExportApi; readonly role: MemberRole | null };
  /** The branding of the client version (F3 §3); the section is left out without it. */
  branding?: BrandingApi;
  now?: () => Date;
}) {
  // Worked out on every render, so a page left open into a new UTC month offers it.
  const months = lastMonths(now());
  // The month lives in the address (`/reports?month=2026-11`), so a reload or a shared link keeps
  // it (C5 walk 5, #12). Only a month the picker offers is read; anything else is this month.
  const [month, setMonth] = useState(() => monthOf(months) ?? months[0] ?? "");
  const [state, setState] = useState<State>({ kind: "loading" });
  // What sits below the report is shown once the first read has an answer (or failed): the report
  // would push it down (layout shift). The branding section is mounted at once, so its own read
  // runs alongside; a later month keeps the page as it is.
  const [settled, setSettled] = useState(false);
  if (!settled && state.kind !== "loading") setSettled(true);
  const latest = useRef(0);
  // An answer that lands after the page has gone is dropped: setting state then reaches for a
  // window that may be gone (as ApiKeys, C11 run 51778758381).
  useEffect(
    () => () => {
      latest.current++;
    },
    [],
  );

  const read = useCallback(
    (m: string) => {
      const mine = ++latest.current;
      setState({ kind: "loading" }); // no figures of another month while this one is in flight
      return api.getReport(m).then(
        (report) => {
          if (mine === latest.current) setState({ kind: "ready", report });
        },
        (err: unknown) => {
          if (mine !== latest.current) return;
          setState({
            kind:
              err instanceof ApiProblem && err.problem.code === "validation_failed"
                ? "bad-month"
                : "failed",
          });
        },
      );
    },
    [api],
  );
  useEffect(() => {
    void read(month);
  }, [read, month]);

  return (
    <section aria-labelledby="report-title" className="report-page">
      <PageHeader title="Monthly report" titleId="report-title" />
      <label className="report-month">
        Month (UTC){" "}
        <select
          value={month}
          onChange={(e) => {
            setMonth(e.target.value);
            keepMonth(e.target.value, months[0] ?? "");
          }}
        >
          {(months.includes(month) ? months : [...months, month]).map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      {state.kind === "loading" && <Loading>Loading the report…</Loading>}
      {state.kind === "bad-month" && <p role="alert">This month cannot be shown.</p>}
      {state.kind === "failed" && (
        <LoadFailed onRetry={() => void read(month)}>Could not load the report.</LoadFailed>
      )}
      {state.kind === "ready" && (
        <ReportBody report={state.report} current={state.report.month === months[0]} />
      )}
      {exporter !== undefined &&
        exporter.role !== null &&
        EXPORT_ROLES.includes(exporter.role) &&
        settled && <ReportExport api={exporter.api} month={month} />}
      {branding !== undefined && settled && (
        <p>
          This month under your name, to print or save as a PDF:{" "}
          <Link to={monthPath(CLIENT_REPORT_PATH, month, months[0] ?? "")}>Client version</Link>
        </p>
      )}
      {branding !== undefined && (
        <div hidden={!settled}>
          <BrandingSettings api={branding} visible={settled} />
        </div>
      )}
    </section>
  );
}

function Summary({ report, current }: { report: MonthlyReport; current: boolean }) {
  const { totals, cost, budget } = report;
  const verified = totals.succeeded_by_evidence.verified;
  return (
    <div className="report-summary" data-testid="report-summary">
      <StatCard label="Actions" value={String(totals.proposed)} hint="proposed this month" />
      <StatCard
        label="Verified"
        value={`${String(verified)} of ${String(totals.succeeded)}`}
        hint={verifiedShare(verified, totals.succeeded)}
      />
      <StatCard
        label="Metered, not self-reported"
        value={
          cost.length === 0
            ? "none"
            : cost
                .map((c) => withPending(money(c.measured_micros, c.currency), c.pending_actions))
                .join(" · ")
        }
        hint="as in the cost table below; pending actions in its last column"
      />
      {budget !== null && current && (
        <StatCard
          label="Budget"
          value={`${money(budget.available_micros, budget.currency)} available`}
          hint={`of ${money(budget.limit_micros, budget.currency)} this month`}
        />
      )}
    </div>
  );
}

function ReportBody({ report, current }: { report: MonthlyReport; current: boolean }) {
  const { totals, cost, x402_payments: x402, budget, rows } = report;
  return (
    <>
      {/* One text node, so the sentence reads and matches as one; the exact instant is in title. */}
      <p className="report-counted" title={report.generated_at}>
        {`${report.month}, counted at ${absoluteUtc(report.generated_at)}.`}
      </p>
      <Summary report={report} current={current} />
      <Card title="Actions">
        <dl className="report-counts">
          {COUNTS.map(([key, label]) => (
            <div key={key}>
              <dt>{label}</dt>
              <dd>{totals[key]}</dd>
            </div>
          ))}
          {STATE_COUNTS.map(([key, label]) => {
            const n = totals[key];
            return n === undefined ? null : (
              <div key={key}>
                <dt>{label}</dt>
                <dd>{n}</dd>
              </div>
            );
          })}
        </dl>
        <p className="report-prose">
          Succeeded, by evidence: {totals.succeeded_by_evidence.verified} verified by an independent
          read, {totals.succeeded_by_evidence.observed} observed,{" "}
          {totals.succeeded_by_evidence.self_reported} self-reported.
        </p>
        <p className="report-prose">
          Evidence: <em>verified</em> means Levyrail checked the outcome with an independent read
          and stored the evidence; <em>observed</em> means Levyrail saw it through a read-only
          check; <em>self-reported</em> means the customer said so and Levyrail did not check.
        </p>
        <p className="report-prose">
          Read-back: what Levyrail found when it read the target itself. Outcome is what the run
          reported; when the two differ, both are shown.
        </p>
      </Card>

      <Card title="Cost">
        {cost.length === 0 ? (
          <EmptyState>
            <p>No cost this month.</p>
          </EmptyState>
        ) : (
          <div className="lr-table-frame">
            <table tabIndex={0} aria-label="Cost" className="report-cost" role="table">
              <thead role="rowgroup">
                <tr role="row">
                  {COST_COLUMNS.map((c) => (
                    <th key={c} scope="col" role="columnheader">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody role="rowgroup">
                {cost.map((c) => (
                  <tr key={c.currency} role="row">
                    <th scope="row" role="rowheader">
                      {c.currency}
                    </th>
                    {/* On a phone each value shows its column's name (report.css). */}
                    <td role="cell" data-label={COST_COLUMNS[1]}>
                      {money(c.reconciled_micros, c.currency)}
                    </td>
                    <td role="cell" data-label={COST_COLUMNS[2]}>
                      {money(c.metered_micros, c.currency)}
                    </td>
                    <td role="cell" data-label={COST_COLUMNS[3]}>
                      {money(c.self_reported_micros, c.currency)}
                    </td>
                    <td role="cell" data-label={COST_COLUMNS[4]}>
                      {money(c.measured_micros, c.currency)}
                    </td>
                    <td role="cell" data-label={COST_COLUMNS[5]}>
                      {c.pending_actions}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="report-prose">
          The checked and the metered figures cover different actions: neither is part of the other.
          Self-reported: what your agent reported, or a person who settled an unknown outcome;
          Levyrail did not measure or check it. A cost still pending is counted as an action, not as
          zero.
        </p>
      </Card>

      <Card title="Payments made by your agent (x402)">
        {x402.length === 0 ? (
          <EmptyState>
            <p>No x402 payments this month.</p>
          </EmptyState>
        ) : (
          <>
            <div className="lr-table-frame">
              <table tabIndex={0} aria-label="Payments made by your agent (x402)">
                <thead>
                  <tr>
                    <th scope="col">Network</th>
                    <th scope="col">Token contract</th>
                    <th scope="col">Amount, in the token&apos;s smallest unit</th>
                    <th scope="col">Payments</th>
                  </tr>
                </thead>
                <tbody>
                  {x402.map((p) => (
                    <tr key={`${p.network} ${p.asset}`}>
                      <td>{p.network}</td>
                      <td>
                        <code>{p.asset}</code>
                      </td>
                      <td>{p.amount}</td>
                      <td>{p.payments}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="report-prose">
              All self-reported: your agent paid and said so; Levyrail holds no funds and checks no
              chain. These payments are not part of the cost above.
            </p>
          </>
        )}
      </Card>

      {budget === null && current && (
        <p>
          No single budget to show for this month: see <Link to={BUDGETS_PATH}>Budget</Link>.
        </p>
      )}
      {budget !== null && (
        <Card title="Budget this month">
          <p className="report-prose">
            Limit {money(budget.limit_micros, budget.currency)}; spent (metered so far){" "}
            {money(budget.spent_micros, budget.currency)}; held (reserved by actions in flight, not
            spent) {money(budget.held_micros, budget.currency)}; available{" "}
            {money(budget.available_micros, budget.currency)}.
          </p>
          {budget.blocked && (
            <p role="alert">
              New proposals are refused for this budget
              {budget.blocked_reason === null ? "." : `: ${budget.blocked_reason}.`}
            </p>
          )}
        </Card>
      )}

      <Card title="Each action" padding="flush">
        {rows.length === 0 ? (
          <EmptyState>
            <p>No actions this month.</p>
          </EmptyState>
        ) : (
          <>
            {report.more && (
              <p className="report-more">Showing the newest actions only: more exist this month.</p>
            )}
            <Table
              caption="Each action"
              captionHidden
              stack
              columns={ROW_COLUMNS}
              rows={rows}
              rowKey={(r) => r.action_id}
            />
          </>
        )}
      </Card>
    </>
  );
}

export { CLIENT_REPORT_PATH, REPORT_PATH };

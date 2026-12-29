import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiProblem } from "./api.js";
import type { BrandingApi, ReportBranding } from "./branding.js";
import type { AccountApi } from "./planned-account.js";
import type { MonthlyReport, ReportApi } from "./report.js";
import {
  CLIENT_REPORT_PATH,
  COUNTS,
  keepMonth,
  lastMonths,
  money,
  monthOf,
  monthPath,
  REPORT_PATH,
  rowCostParts,
  verifiedShare,
  withPending,
} from "./Report.js";
import { ReceiptQr, receiptPageUrl } from "./ReceiptQr.js";
import { Link } from "./router.js";
import { LoadFailed, Loading } from "./PageState.js";
import { Badge, StatusBadge, type Tone } from "./ui/Badge.js";
import { buttonClass } from "./ui/Button.js";
import { type Column, Table } from "./ui/Table.js";
import "./client-report.css";

export { CLIENT_REPORT_PATH };

type Read<T> =
  | { readonly kind: "loading" | "failed" | "unavailable" }
  | { readonly kind: "ready"; readonly value: T };

const EVIDENCE = { verified: "verified", observed: "observed", self_reported: "self-reported" };
/** Only an independent read is green (hard rule 6); what nobody checked is neutral. */
const EVIDENCE_TONES: Readonly<Record<keyof typeof EVIDENCE, Tone>> = {
  verified: "success",
  observed: "info",
  self_reported: "neutral",
};
const ACCENT = /^#[0-9a-f]{6}$/;

/** `2026-12-28T12:00:00Z` as `2026-12-28 12:00`; anything else is printed as the server sent it. */
function minute(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z$/.exec(iso);
  return m === null ? iso : `${m[1] ?? ""} ${m[2] ?? ""}`;
}
const when = (iso: string) => (minute(iso) === iso ? iso : `${minute(iso)} UTC`);

/** Who decided, in words a client knows, not the policy's codes. */
function decision(r: MonthlyReport["rows"][number]): string {
  // A person's answer, when one is recorded, is what happened; "waiting" only when it says so.
  if (r.approval === "approved") return "Approved by a person";
  if (r.approval === "refused") return "Refused by a person";
  if (r.approval === "waiting") return "Waiting for a person";
  // ADR-027 §7.2 item 1: an approval that lost its validity, or ran out of time, did not run.
  if (r.approval === "invalidated")
    return "Approval no longer valid: the action changed, so it did not run";
  if (r.approval === "expired") return "Ran out of time: it did not run";
  if (r.policy_decision === "ALLOW") return "Allowed by policy";
  if (r.policy_decision === "DENY") return "Refused by policy";
  return "Needed a person; no answer recorded";
}

/**
 * A row as GET /v1/report gives it once ADR-031 lands: `public_id` is the receipt's public id, or
 * null when it has no public page. Until the contract carries it the field is simply absent.
 */
type Row = MonthlyReport["rows"][number] & { readonly public_id?: string | null };

/** The receipt's public page on this app's own origin, or null (ADR-031 §2.4). */
function verifyUrl(r: Row, origin: string): string | null {
  return r.public_id == null ? null : receiptPageUrl(origin, r.public_id);
}

/** "Verify online": the QR and a link under it, both the same URL; nothing when there is none. */
function verifyColumn(origin: string): Column<Row> {
  return {
    key: "verify",
    header: "Verify online",
    cell: (r) => {
      const url = verifyUrl(r, origin);
      if (url === null || r.public_id == null) return null;
      return (
        <span className="client-verify">
          <ReceiptQr origin={origin} publicId={r.public_id} className="client-qr" />
          {/* The name stays "Verify online"; the row's action and time describe it, so a screen
              reader's list of links tells them apart (C12's nit on #1855, WCAG 2.4.4). */}
          <a href={url} aria-describedby={`verify-${r.action_id}`}>
            Verify online
          </a>
          <span id={`verify-${r.action_id}`} className="lr-visually-hidden">
            {r.type}, {when(r.created_at)}
          </span>
        </span>
      );
    },
  };
}

/** The amount on one line and what kind of amount it is under it (C9's nit on #1654: no parsing). */
function CostCell({ cost }: { cost: Row["cost"] }) {
  const { amount, kind } = rowCostParts(cost);
  if (kind === null) return <>{amount}</>;
  return (
    <>
      <span className="client-amount">{amount}</span>
      <span className="client-sub">{kind}</span>
    </>
  );
}

/** The actions table: on a phone each action is a block with its column names (ui/Table stack). */
const ACTION_COLUMNS: readonly Column<Row>[] = [
  {
    key: "time",
    header: "Time (UTC)",
    cell: (r) => <span className="nowrap">{minute(r.created_at)}</span>,
  },
  { key: "type", header: "Action", cell: (r) => <span className="client-oneline">{r.type}</span> },
  {
    key: "target",
    header: "Target",
    cell: (r) => <span className="client-target client-oneline">{r.target ?? "none"}</span>,
  },
  { key: "agent", header: "Agent", cell: (r) => <span className="nowrap">{r.agent_name}</span> },
  {
    key: "decision",
    header: "Decision",
    cell: (r) => <span className="client-decision">{decision(r)}</span>,
  },
  {
    key: "outcome",
    header: "Outcome",
    cell: (r) => (
      <>
        {r.outcome === null ? "not ended" : <StatusBadge status={r.outcome} />}
        {r.settled_by_customer && (
          <span className="client-sub"> (settled by the customer, self-reported)</span>
        )}
        {/* ADR-027 §7.2 item 2: a success whose own independent read failed says so beside it. */}
        {r.outcome === "SUCCEEDED" && r.verification === "FAILED" && (
          <span className="client-sub"> but the check did not find what was declared</span>
        )}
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
        <Badge tone={EVIDENCE_TONES[r.evidence_level]}>{EVIDENCE[r.evidence_level]}</Badge>
      ),
  },
  { key: "cost", header: "Cost", align: "end", cell: (r) => <CostCell cost={r.cost} /> },
];

/**
 * `/report/client`: the month's report under the agency's name, for the agency's own client
 * (F3 spec §2, §5). It is drawn without the app's header and names Levyrail nowhere, not even in
 * the tab title a browser prints, except one footer line on the free plan (maintainer decision of
 * 18/12): "Generated with Levyrail". A paid plan stays fully white-label, and so does a plan that
 * could not be read: the line is shown only when the plan is read as free. Every figure is the
 * server's (api-spec §4.12); the page adds
 * nothing up. Stored text is rendered as React text, and the logo is the only thing loaded from
 * another origin.
 */
export function ClientReport({
  api,
  now = () => new Date(),
  origin = window.location.origin,
}: {
  /** `getUsage` gives the org's plan; without it, or when it fails, the page stays white-label. */
  api: ReportApi & BrandingApi & { readonly getUsage?: AccountApi["getUsage"] };
  now?: () => Date;
  /** The app's own origin, for the "Verify online" links (ADR-031 §2.3); tests pass their own. */
  origin?: string;
}) {
  const months = lastMonths(now());
  // The month comes with the link from Reports and goes back with "Back to the report" (C5 W8-1):
  // an agency must never print another month than the one it chose.
  const [month, setMonth] = useState(() => monthOf(months, CLIENT_REPORT_PATH) ?? months[0] ?? "");
  const reportPath = monthPath(REPORT_PATH, month, months[0] ?? "");
  const [brand, setBrand] = useState<Read<ReportBranding | null>>({ kind: "loading" });
  const [report, setReport] = useState<
    | { readonly kind: "loading" | "failed" }
    | { readonly kind: "ready"; readonly value: MonthlyReport }
  >({ kind: "loading" });
  const latestBrand = useRef(0);
  const latestReport = useRef(0);
  // An answer that lands after the page has gone is dropped: setting state then reaches for a
  // window that may be gone (as ApiKeys, C11 run 51778758381).
  useEffect(
    () => () => {
      latestBrand.current++;
      latestReport.current++;
    },
    [],
  );

  const readBrand = useCallback(() => {
    const mine = ++latestBrand.current;
    setBrand({ kind: "loading" });
    api.getReportBranding().then(
      (value) => {
        if (mine === latestBrand.current) setBrand({ kind: "ready", value });
      },
      (err: unknown) => {
        if (mine !== latestBrand.current) return;
        const apis404 =
          err instanceof ApiProblem &&
          err.problem.status === 404 &&
          err.problem.code === "not_found";
        setBrand({ kind: apis404 ? "unavailable" : "failed" });
      },
    );
  }, [api]);

  const readReport = useCallback(
    (m: string) => {
      const mine = ++latestReport.current;
      setReport({ kind: "loading" }); // no figures of another month while this one is in flight
      api.getReport(m).then(
        (value) => {
          if (mine === latestReport.current) setReport({ kind: "ready", value });
        },
        () => {
          if (mine === latestReport.current) setReport({ kind: "failed" });
        },
      );
    },
    [api],
  );

  // The free plan carries one "Generated with Levyrail" line; any other answer, or none, does not.
  const [free, setFree] = useState(false);
  useEffect(() => {
    let current = true;
    setFree(false);
    if (api.getUsage === undefined) return;
    api.getUsage().then(
      (usage) => {
        if (current) setFree(usage.plan === "free");
      },
      () => undefined, // unread: white-label, as a paid plan
    );
    return () => {
      current = false;
    };
  }, [api]);

  useEffect(readBrand, [readBrand]);
  useEffect(() => {
    readReport(month);
  }, [readReport, month]);

  const name = brand.kind === "ready" ? (brand.value?.display_name ?? null) : null;
  // The printed page carries the tab title: the agency's, or a neutral one, never the app's.
  useLayoutEffect(() => {
    const before = document.title;
    document.title = name === null ? `Report ${month}` : `${name}, report ${month}`;
    return () => {
      document.title = before;
    };
  }, [name, month]);

  const back = (
    <p className="screen-only">
      <Link className="go" to={reportPath}>
        Back to the report
      </Link>
    </p>
  );
  // The month and the print button only once there is a page under the agency's name to print.
  // Back sits apart on the left; neither is printed.
  const controls = (
    <div className="screen-only client-controls">
      <Link className="go" to={reportPath}>
        Back to the report
      </Link>
      <div className="client-controls-end">
        <label>
          Month (UTC){" "}
          <select
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              keepMonth(e.target.value, months[0] ?? "", CLIENT_REPORT_PATH);
            }}
          >
            {(months.includes(month) ? months : [...months, month]).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={buttonClass("primary")}
          onClick={() => {
            window.print();
          }}
        >
          Print / Save as PDF
        </button>
      </div>
    </div>
  );
  const named = brand.kind === "ready" && brand.value !== null;
  // Until the agency's page is shown its name is not known: the page still has its one h1 (#1033).
  const title = <h1>Client report</h1>;

  if (brand.kind === "unavailable")
    return (
      <section>
        {title}
        {named ? controls : back}
        <p>The client version is not available on this server yet.</p>
      </section>
    );
  if (brand.kind === "ready" && brand.value === null)
    return (
      <section>
        {title}
        {named ? controls : back}
        <p>
          No branding is saved yet. Save your name for the client version on{" "}
          <Link to={REPORT_PATH}>the report page</Link> first.
        </p>
      </section>
    );
  if (brand.kind === "failed" || report.kind === "failed")
    return (
      <section>
        {title}
        {named ? controls : back}
        <LoadFailed
          onRetry={() => {
            if (brand.kind === "failed") readBrand();
            if (report.kind !== "ready") readReport(month);
          }}
        >
          Could not load the client version.
        </LoadFailed>
      </section>
    );
  if (brand.kind !== "ready" || brand.value === null || report.kind !== "ready")
    return (
      <section>
        {title}
        {named ? controls : back}
        <Loading>Loading the client version…</Loading>
      </section>
    );

  return (
    <>
      {controls}
      <ClientBody
        branding={brand.value}
        report={report.value}
        current={report.value.month === months[0]}
        free={free}
        origin={origin}
      />
    </>
  );
}

function ClientBody({
  branding,
  report,
  current,
  free,
  origin,
}: {
  branding: ReportBranding;
  report: MonthlyReport;
  current: boolean;
  /** The org is on the free plan: the footer carries "Generated with Levyrail". */
  free: boolean;
  /** The app's origin for the "Verify online" links. */
  origin: string;
}) {
  const { totals, cost, x402_payments: x402, budget } = report;
  const rows: readonly Row[] = report.rows;
  // ADR-031 §2.5 (a): on every plan. Only the link's href and the QR carry the app origin; the
  // visible text never names Levyrail.
  const verify = rows.some((r) => verifyUrl(r, origin) !== null);
  const accent =
    branding.accent_color !== null && ACCENT.test(branding.accent_color)
      ? ({ "--accent": branding.accent_color } as CSSProperties)
      : undefined;
  const [logoFailed, setLogoFailed] = useState(false);
  const evidence = totals.succeeded_by_evidence;
  return (
    <article className="client-report" data-testid="client-report" style={accent}>
      <div className="client-head">
        {branding.logo_url !== null && !logoFailed && (
          // A logo that cannot be loaded (gone, or not allowed by the page's CSP) is left out,
          // not shown as a broken image on the client's copy.
          <img
            src={branding.logo_url}
            alt={`${branding.display_name} logo`}
            referrerPolicy="no-referrer"
            onError={() => {
              setLogoFailed(true);
            }}
          />
        )}
        <div>
          <h1>{branding.display_name}</h1>
          <p>
            Report of agent actions, {report.month} (UTC). Generated {when(report.generated_at)}.
          </p>
        </div>
      </div>

      {/* The summary repeats the server's figures; nothing on the page is summed (§4.12). */}
      <div className="client-summary" data-testid="client-summary">
        <div className="client-tile">
          <p className="client-tile-label">Actions</p>
          <p className="client-tile-value">{totals.proposed}</p>
          <p className="client-tile-note">proposed this month</p>
        </div>
        <div className="client-tile">
          <p className="client-tile-label">Verified</p>
          <p className="client-tile-value">
            {evidence.verified} of {totals.succeeded}
          </p>
          <p className="client-tile-note">{verifiedShare(evidence.verified, totals.succeeded)}</p>
        </div>
        {/* ADR-027 §7.2 item 3: the server's count, shown only when there is one; never a 0. */}
        {totals.verification_failed !== undefined && totals.verification_failed > 0 && (
          <div className="client-tile">
            <p className="client-tile-label">Read did not match</p>
            <p className="client-tile-value">{totals.verification_failed}</p>
            <p className="client-tile-note">
              successes where the check did not find what was declared
            </p>
          </div>
        )}
        <div className="client-tile">
          <p className="client-tile-label">Measured</p>
          {cost.length === 0 ? (
            <p className="client-tile-value">none</p>
          ) : (
            cost.map((c) => (
              <p key={c.currency} className="client-tile-line">
                {withPending(money(c.measured_micros, c.currency), c.pending_actions)}
              </p>
            ))
          )}
          <p className="client-tile-note">
            as in the cost table below; checked and self-reported costs are listed there separately
          </p>
        </div>
        {budget !== null && current && (
          <div className="client-tile">
            <p className="client-tile-label">Budget this month</p>
            <p className="client-tile-line">
              {money(budget.available_micros, budget.currency)} available
            </p>
            <p className="client-tile-note">
              Limit {money(budget.limit_micros, budget.currency)}; spent{" "}
              {money(budget.spent_micros, budget.currency)}; held for actions in flight{" "}
              {money(budget.held_micros, budget.currency)}.
            </p>
          </div>
        )}
      </div>

      <h2 id="client-rows">Each action</h2>
      {rows.length === 0 ? (
        <p>No actions this month.</p>
      ) : (
        <>
          {report.more && <p>Showing the newest actions only: more exist this month.</p>}
          {verify && (
            <p className="client-verify-note">
              Links open each receipt as it is now; a receipt withdrawn later no longer opens.
            </p>
          )}
          <div className={verify ? "client-actions--verify" : undefined}>
            <Table
              caption="Each action"
              captionHidden
              stack
              columns={verify ? [...ACTION_COLUMNS, verifyColumn(origin)] : ACTION_COLUMNS}
              rows={rows}
              rowKey={(r) => r.action_id}
            />
          </div>
        </>
      )}

      <h2>Actions</h2>
      <dl className="client-counts">
        {COUNTS.map(([key, label]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>{totals[key]}</dd>
          </div>
        ))}
        <div>
          <dt>Succeeded, by evidence</dt>
          <dd>
            {evidence.verified} verified, {evidence.observed} observed, {evidence.self_reported}{" "}
            self-reported
          </dd>
        </div>
      </dl>

      <h2 id="client-cost">Cost</h2>
      {cost.length === 0 ? (
        <p>No cost this month.</p>
      ) : (
        <table tabIndex={0} aria-labelledby="client-cost" className="client-cost">
          <thead>
            <tr>
              <th scope="col">Currency</th>
              <th scope="col" className="num">
                Checked against a provider&apos;s bill
              </th>
              <th scope="col" className="num">
                Self-reported
              </th>
              <th scope="col" className="num">
                Measured
              </th>
              <th scope="col" className="num">
                Actions with cost still pending
              </th>
            </tr>
          </thead>
          <tbody>
            {cost.map((c) => (
              <tr key={c.currency}>
                <th scope="row">{c.currency}</th>
                <td className="num" data-label="Checked against a provider's bill">
                  {withPending(money(c.reconciled_micros, c.currency), c.pending_actions)}
                </td>
                <td className="num" data-label="Self-reported">
                  {withPending(money(c.self_reported_micros, c.currency), c.pending_actions)}
                </td>
                <td className="num" data-label="Measured">
                  {withPending(money(c.measured_micros, c.currency), c.pending_actions)}
                </td>
                <td className="num" data-label="Actions with cost still pending">
                  {c.pending_actions}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {x402.length > 0 && (
        <>
          <h2 id="client-x402">Payments made by the agent (x402)</h2>
          <table tabIndex={0} aria-labelledby="client-x402">
            <thead>
              <tr>
                <th scope="col">Network</th>
                <th scope="col">Token contract</th>
                <th scope="col" className="num">
                  Amount, in the token&apos;s smallest unit
                </th>
                <th scope="col" className="num">
                  Payments
                </th>
              </tr>
            </thead>
            <tbody>
              {x402.map((p) => (
                <tr key={`${p.network} ${p.asset}`}>
                  <td>{p.network}</td>
                  <td>
                    <code>{p.asset}</code>
                  </td>
                  <td className="num">{p.amount}</td>
                  <td className="num">{p.payments}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <div className="client-notes">
        <h2>What the words mean</h2>
        <p data-testid="evidence-legend">
          <em>Verified:</em> the outcome was checked with an independent read of the target, and the
          evidence is kept in the action records. <em>Observed:</em> the outcome was seen through a
          read-only check. <em>Self-reported:</em> the agent or the account holder said so, and it
          was not checked. These words describe how each outcome was recorded; they are not an
          audit.
        </p>
        <p>
          Checked: read from a provider&apos;s bill. Self-reported: what the agent reported, or a
          person who settled an unknown outcome; not checked. Measured: counted when the work was
          done, not yet checked against a bill. A cost still pending is counted as an action, not as
          zero.
        </p>
        {x402.length > 0 && (
          <p>
            Payments made by the agent are self-reported: the agent paid and said so; no chain was
            checked. They are not part of the cost above.
          </p>
        )}
      </div>

      <div className="client-foot" data-testid="client-footer">
        {branding.footer_text !== null && (
          <p className="client-footer-text">{branding.footer_text}</p>
        )}
        <p>Generated from the action records of this account. Not an invoice or a tax document.</p>
        {free && <p className="client-generated-with">Generated with Levyrail</p>}
      </div>
    </article>
  );
}

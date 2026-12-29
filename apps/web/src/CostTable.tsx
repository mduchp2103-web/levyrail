import { useId } from "react";
import type { ReceiptCost } from "./levyrail-api.js";
import { formatMicros } from "./money.js";
import type { Exact, ReceiptAmount } from "./planned.js";
import { StatusBadge } from "./ui/Badge.js";

const NOT_REPORTED = "not reported";
const BASIS: Readonly<Record<string, string>> = {
  provider_usage: "provider usage",
  provider_billing: "provider billing",
  server_cap: "server cap",
  customer_estimate: "customer estimate",
  customer_reported: "self-reported by the customer",
  // A person of the workspace settled an unknown outcome at the cap (ADR-004b §3); C9 8155025604.
  operator_decision: "set at the cap by a person",
};

/**
 * A known amount. The server rounds a fractional value up to the micro-unit (ADR-004b §4); the
 * page shows that value and puts the exact one on hover. An unreadable amount says so, never 0.
 */
function Money({ micros, currency, exact }: { micros: string; currency: string; exact?: Exact }) {
  const text = formatMicros(micros);
  const shown = text === null ? "unreadable amount" : `${text} ${currency}`;
  if (exact === undefined) return <>{shown}</>;
  return <span title={`exact: ${exact.num}/${exact.den} micro-units, rounded up`}>{shown}</span>;
}

/**
 * The Reserved column. A line that sends no `reserved` of its own while its best-known amount is
 * pending with a hold shows that hold here, so the row never says "not reported" and "reserved
 * 0.25" at once (walk 6, W6-5). It is the hold's own figure, never a 0 (hard rule 7).
 */
function reservedOf(line: {
  readonly reserved?: ReceiptAmount;
  readonly amount?: ReceiptAmount;
}): ReceiptAmount | undefined {
  if (line.reserved !== undefined) return line.reserved;
  const best = line.amount;
  return best?.state === "pending" && best.reserved_micros !== undefined
    ? { state: "known", amount_micros: best.reserved_micros }
    : undefined;
}

/** One cost value. Pending is the word "pending"; a value the server did not send is "not reported". */
function Amount({ value, currency }: { value: ReceiptAmount | undefined; currency: string }) {
  if (value === undefined) return <>{NOT_REPORTED}</>;
  if (value.state === "not_applicable") return <>n/a ({value.note})</>;
  if (value.state === "pending")
    return value.reserved_micros === undefined ? (
      <>pending</>
    ) : (
      <>
        pending (reserved <Money micros={value.reserved_micros} currency={currency} />)
      </>
    );
  const source = [
    value.basis === undefined ? null : (BASIS[value.basis] ?? value.basis),
    value.level ?? null,
  ].filter((part) => part !== null);
  return (
    <>
      <Money
        micros={value.amount_micros}
        currency={currency}
        {...(value.exact === undefined ? {} : { exact: value.exact })}
      />
      {source.length > 0 && ` (${source.join(", ")})`}
    </>
  );
}

const COLUMNS = [
  "Line",
  "Status",
  "Estimated",
  "Reserved",
  "Metered",
  "Reconciled",
  "Best known",
] as const;

/** One hint per cost column (walk 18, C9 8040924184); shown on hover, the name stays the label. */
const HINTS: Partial<Record<(typeof COLUMNS)[number], string>> = {
  // F8-13: the cell names its basis (a provider's usage, or the customer's estimate or report), so
  // the hint claims none.
  Estimated: "Set before it ran; the cell says on what basis",
  Reserved: "Held from the budget before it ran",
  Metered: "Recorded after it ran; the cell says on what basis",
  Reconciled: "Matched against the provider's bill",
  "Best known": "Reconciled if known, else metered",
};

/**
 * The cost axis of a receipt. Estimated, reserved, metered and reconciled are four columns and
 * are never merged (hard rule 7); "best known" is the server's own `amount` (reconciled, else
 * metered, else pending). Nothing is added up here: the total is the server's.
 */
export function CostTable({ cost }: { cost: ReceiptCost }) {
  const { total } = cost;
  const title = useId();
  return (
    <section aria-label="Cost">
      <h2 id={title}>Cost</h2>
      {/* `cards`: on a phone each line is a card, each value after its column's name. The roles
          are stated because a WebKit drops them when a phone changes the cells' display. */}
      <table role="table" className="cards" tabIndex={0} aria-labelledby={title}>
        <thead role="rowgroup">
          <tr role="row">
            {COLUMNS.map((name) => (
              <th role="columnheader" key={name} title={HINTS[name]}>
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {cost.lines.map((line, i) => (
            <tr role="row" key={i}>
              <td role="cell" data-label={COLUMNS[0]}>
                {line.kind}
              </td>
              <td role="cell" data-label={COLUMNS[1]} data-status={line.cost_status}>
                {/* The state's word; the enum stays in data-status. The tone never carries the
                meaning alone. */}
                <StatusBadge status={line.cost_status} />
              </td>
              {[line.estimated, reservedOf(line), line.metered, line.reconciled, line.amount].map(
                (value, column) => (
                  <td role="cell" data-label={COLUMNS[column + 2]} key={column}>
                    <Amount value={value} currency={cost.currency} />
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <p data-testid="cost-total">
        Total:{" "}
        {total.state === "known" ? (
          <Money
            micros={total.amount_micros}
            currency={cost.currency}
            {...(total.exact === undefined ? {} : { exact: total.exact })}
          />
        ) : total.known_micros === "0" ? (
          "pending"
        ) : (
          <>
            pending (known so far: <Money micros={total.known_micros} currency={cost.currency} />)
          </>
        )}
      </p>
    </section>
  );
}

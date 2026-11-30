import type { ActionReceipt } from "./levyrail-api.js";
import { formatMicros } from "./money.js";
import type { CostValues, Exact, ReceiptAmount } from "./planned.js";

type Cost = ActionReceipt["cost"];

const NOT_REPORTED = "not reported";
const BASIS: Readonly<Record<string, string>> = {
  provider_usage: "provider usage",
  provider_billing: "provider billing",
  server_cap: "server cap",
  customer_estimate: "customer estimate",
  customer_reported: "self-reported by the customer",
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

/**
 * The cost axis of a receipt. Estimated, reserved, metered and reconciled are four columns and
 * are never merged (hard rule 7); "best known" is the server's own `amount` (reconciled, else
 * metered, else pending). Nothing is added up here: the total is the server's.
 */
export function CostTable({ cost }: { cost: Cost }) {
  const total: Cost["total"] & { readonly exact?: Exact } = cost.total;
  return (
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
            <th>Best known</th>
          </tr>
        </thead>
        <tbody>
          {cost.lines.map((line: Cost["lines"][number] & CostValues, i) => (
            <tr key={i}>
              <td>{line.kind}</td>
              <td>{line.cost_status}</td>
              {[line.estimated, line.reserved, line.metered, line.reconciled, line.amount].map(
                (value, column) => (
                  <td key={column}>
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

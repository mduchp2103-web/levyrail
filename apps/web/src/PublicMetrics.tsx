import { useEffect, useState } from "react";
import type { ApiClient } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";

/**
 * `GET /public/metrics` (api-spec §6.6c, ADR-022 §2): `planned`, typed and checked by hand as the
 * contract (`packages/contracts/src/api/public-metrics.ts`) checks it.
 */
interface Outcomes {
  readonly verified: number;
  readonly failed: number;
  readonly unknown: number;
  readonly not_checked: number;
}
interface PublicMetrics {
  readonly as_of: string;
  readonly outcomes_all_time: Outcomes | null;
  readonly outcomes_30d: Outcomes | null;
  readonly organizations_with_verified_action: number | null;
  readonly chain_verified_payments: number | null;
  readonly signed_receipts: number | null;
}

const OUTCOME_KEYS = ["verified", "failed", "unknown", "not_checked"] as const;
const KEYS = [
  "as_of",
  "outcomes_all_time",
  "outcomes_30d",
  "organizations_with_verified_action",
  "chain_verified_payments",
  "signed_receipts",
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** Exactly these keys, no other. */
const hasKeys = (o: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isOutcomes = (v: unknown): v is Outcomes =>
  isRecord(v) && hasKeys(v, OUTCOME_KEYS) && OUTCOME_KEYS.every((k) => isCount(v[k]));
/** The start of a UTC day that exists (`2027-02-31` matches the pattern but is not a date). */
const isDayStart = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T00:00:00Z$/.test(v) &&
  new Date(v).toISOString().slice(0, 10) === v.slice(0, 10);

/** Only a well-formed answer is shown; anything else is treated as a failure, never guessed. */
function isPublicMetrics(a: unknown): a is PublicMetrics {
  if (!isRecord(a) || !hasKeys(a, KEYS) || !isDayStart(a.as_of)) return false;
  const shapes =
    (a.outcomes_all_time === null || isOutcomes(a.outcomes_all_time)) &&
    (a.outcomes_30d === null || isOutcomes(a.outcomes_30d)) &&
    (["organizations_with_verified_action", "chain_verified_payments", "signed_receipts"] as const)
      .map((k) => a[k])
      .every((v) => v === null || isCount(v));
  if (!shapes) return false;
  // The threshold (ADR-022 §2.3): below it all five are null together; above it the three outcome
  // fields are set, and the other two may still be null on their own.
  if (a.outcomes_all_time === null) return KEYS.slice(1).every((k) => a[k] === null);
  return a.outcomes_30d !== null && a.organizations_with_verified_action !== null;
}

const count = (n: number) => n.toLocaleString("en-US");
const NOT_MEASURED = "Not measured yet";

/** `2027-03-01T00:00:00Z` → `1 March 2027 (UTC)`. */
const utcDay = (asOf: string) =>
  `${new Date(asOf).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })} (UTC)`;

const OUTCOMES: readonly { key: (typeof OUTCOME_KEYS)[number]; name: string; means: string }[] = [
  {
    key: "verified",
    name: "Verified",
    means: "an independent read after the action found the expected result.",
  },
  {
    key: "failed",
    name: "Failed",
    means:
      "the action failed, or the independent read did not find the expected result (both are counted here).",
  },
  {
    key: "unknown",
    name: "Unknown",
    means: "the outcome could not be established either way; it is left for a person to review.",
  },
  {
    key: "not_checked",
    name: "Not checked",
    means: "the action ran, but no independent read was made.",
  },
];

/** ADR-022 §2.6, verbatim. */
const WORDING =
  "counted from Levyrail's database; sandbox and test-network actions and accounts Levyrail marked internal are excluded. The numbers include every other account that meets the minimum in §2.4, including test accounts of people we know; this is not a count of customers; a small number of accounts can still make up most of a number.";

function About({ asOf }: { asOf: string }) {
  return (
    <>
      <h2>How these numbers are made</h2>
      <p>
        The numbers are taken once a day. These are the numbers of{" "}
        <time dateTime={asOf}>{utcDay(asOf)}</time>.
      </p>
      <p>How they are made: {WORDING}</p>
      <p>
        The minimum of §2.4 (ADR-022): an account created at least 14 days before that day, with
        actions on at least 3 different days. A number here is not a guarantee or a certification.
      </p>
    </>
  );
}

function Other({ term, n, means }: { term: string; n: number | null; means: string }) {
  return (
    <div>
      <dt>{term}</dt>
      <dd>
        {n === null ? NOT_MEASURED : count(n)}
        <p>{means}</p>
      </dd>
    </div>
  );
}

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly metrics: PublicMetrics };

/**
 * The public numbers (ADR-022 §2), for signed-out readers. The four outcomes stand side by side as
 * plain counts, each the same size and weight: no rate, no percentage, no total. A number that is
 * `null` is "Not measured yet", never 0.
 */
export function PublicMetricsPage({ client }: { client: ApiClient }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    client.request<unknown>("GET", "/public/metrics").then(
      (answer) => {
        if (current)
          setState(
            isPublicMetrics(answer) ? { kind: "ready", metrics: answer } : { kind: "failed" },
          );
      },
      () => {
        // 503 (no snapshot yet), 429, no answer: a read changes nothing, so reading again is safe.
        if (current) setState({ kind: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [client, attempt]);

  return (
    <main>
      <h1>Levyrail in numbers</h1>
      {state.kind === "loading" && <Loading />}
      {state.kind === "failed" && (
        <LoadFailed
          onRetry={() => {
            setAttempt((k) => k + 1);
          }}
        >
          The numbers are not available right now. No number is shown rather than an old or a wrong
          one.
        </LoadFailed>
      )}
      {state.kind === "ready" && <Numbers metrics={state.metrics} />}
    </main>
  );
}

function Numbers({ metrics: m }: { metrics: PublicMetrics }) {
  const all = m.outcomes_all_time;
  const recent = m.outcomes_30d;
  if (all === null || recent === null)
    return (
      <>
        <p>
          Not measured yet. The numbers are published once enough accounts are counted, so that no
          single account&apos;s activity can be read from them.
        </p>
        <About asOf={m.as_of} />
      </>
    );
  return (
    <>
      <h2 id="outcomes-title">Finished actions by outcome</h2>
      <table tabIndex={0} aria-labelledby="outcomes-title">
        <caption>
          Last 30 days: actions started in the 30 days before {utcDay(m.as_of)}, in their state on
          that day.
        </caption>
        <thead>
          <tr>
            <th scope="col">Outcome</th>
            <th scope="col">All time</th>
            <th scope="col">Last 30 days</th>
          </tr>
        </thead>
        <tbody>
          {OUTCOMES.map((o) => (
            <tr key={o.key}>
              <th scope="row">{o.name}</th>
              <td>{count(all[o.key])}</td>
              <td>{count(recent[o.key])}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {OUTCOMES.map((o) => (
        <p key={o.key}>
          {o.name}: {o.means}
        </p>
      ))}
      <p>
        Actions still waiting, refused, lapsed or cancelled are not finished and are not counted.
      </p>
      <h2>Other numbers</h2>
      <dl>
        <Other
          term="Organisations with a verified action"
          n={m.organizations_with_verified_action}
          means="Counted organisations with at least one action whose outcome is verified."
        />
        <Other
          term="Payment checks that passed on a mainnet"
          n={m.chain_verified_payments}
          means="Checks of a payment on a public main blockchain network that passed; test networks are left out."
        />
        <Other
          term="Signed receipt versions"
          n={m.signed_receipts}
          means="Receipt versions that carry a stored signature; a revised version counts again. A signature shows who issued a receipt; it is not a verification."
        />
      </dl>
      <About asOf={m.as_of} />
    </>
  );
}

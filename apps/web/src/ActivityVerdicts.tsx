import { lastSevenDays } from "./overview-stats.js";
import { useRead } from "./read-cache.js";
import { VerdictBars, type VerdictDay, type VerdictKind } from "./v3/charts.js";
import type { VerifiedRateApi, VerifiedRates } from "./verified-rate.js";

/**
 * Activity's verdicts a day over seven UTC days (C12's chart list, item 4), drawn only from the
 * totals the API adds up: one verified-rate window a day, the same calls the Overview makes, so a
 * visit from there reads nothing new. The classes are the API's own (ADR-016 §2.1): verified, not
 * checked, failed and unknown; no "observed" or "self-reported" is invented here. A failed read
 * draws nothing: the list below is the page.
 */
export const ACTIVITY_KINDS: readonly VerdictKind[] = [
  ["verified", "Verified", "success"],
  ["not_checked", "Not checked", "neutral"],
  ["failed", "Failed", "danger"],
  ["unknown", "Outcome unknown", "warning"],
];

export function verdictDay(r: VerifiedRates): VerdictDay {
  const sum = (f: (a: VerifiedRates["agents"][number]) => number) =>
    r.agents.reduce((n, a) => n + f(a), 0);
  return {
    day: r.window.since.slice(0, 10),
    counts: {
      verified: sum((a) => a.verified),
      not_checked: sum((a) => a.not_checked),
      failed: sum((a) => a.verification_failed + a.execution_failed),
      unknown: sum((a) => a.unknown),
    },
  };
}

export function ActivityVerdicts({ api, now }: { api: VerifiedRateApi; now: () => Date }) {
  const windows = lastSevenDays(now());
  const key = `verdicts:${windows[0]?.since.toISOString() ?? ""}`;
  const read = useRead(
    key,
    () => Promise.all(windows.map((w) => api.verifiedRates(w))).then((d) => d.map(verdictDay)),
    { hold: false },
  );
  if (read.kind === "failed") return null;
  const days = read.kind === "ready" ? read.value : null;
  const finished = days?.reduce(
    (n, d) => n + Object.values(d.counts).reduce((a, b) => a + b, 0),
    0,
  );
  return (
    <div className="activity-verdicts">
      {days === null ? (
        // A skeleton in the chart's place, and a line for screen readers (L3-F5: a white box).
        <>
          <div className="activity-verdicts-wait lr-skeleton" aria-hidden="true" />
          <p role="status" className="lr-visually-hidden">
            Loading the last 7 days.
          </p>
        </>
      ) : (
        <VerdictBars
          title="Finished actions a day, 7 days"
          value={String(finished ?? 0)}
          sub={`finished · ${String(days.reduce((n, d) => n + (d.counts.verified ?? 0), 0))} verified`}
          days={days.every((d) => Object.values(d.counts).every((c) => c === 0)) ? [] : days}
          kinds={ACTIVITY_KINDS}
        />
      )}
    </div>
  );
}

import { useEffect, useState } from "react";
import type { BudgetApi } from "./budget.js";
import {
  formatBp,
  formatSpend,
  formatWaiting,
  lastSevenDays,
  summarizeWeek,
  type WeekSummary,
} from "./overview-stats.js";
import type { PlannedApi } from "./planned.js";
import { Sparkline } from "./ui/Sparkline.js";
import { StatCard } from "./ui/StatCard.js";
import type { VerifiedRateApi } from "./verified-rate.js";

export type OverviewStatsApi = Pick<PlannedApi, "listActions"> & BudgetApi & VerifiedRateApi;

/** A read in flight (undefined), done, or failed ("failed": the card shows "—", never 0). */
type Read<T> = T | undefined | "failed";

const PAGE = 50;
const NOT_READ = "This figure could not be read just now.";

/** "—" with the reason as its tooltip, for a figure that could not be read (coordinator 7829085833). */
const dash = <abbr title={NOT_READ}>Not available</abbr>;

/**
 * The Overview's four KPI cards (redesign spec v1, data plan 7828338696). Each card has its own
 * read, so one that fails leaves the others standing. The org is the session's (hard rule 2).
 */
export function OverviewStats({ api, now }: { api: OverviewStatsApi; now: () => Date }) {
  const [week, setWeek] = useState<Read<WeekSummary>>(undefined);
  const [waiting, setWaiting] = useState<Read<string>>(undefined);
  const [spend, setSpend] = useState<Read<{ value: string; hint: string } | null>>(undefined);

  useEffect(() => {
    let live = true;
    const set =
      <T,>(f: (v: Read<T>) => void) =>
      (v: Read<T>) => {
        if (live) f(v);
      };
    Promise.all(lastSevenDays(now()).map((w) => api.verifiedRates(w))).then(
      (days) => {
        set(setWeek)(summarizeWeek(days));
      },
      () => {
        set(setWeek)("failed");
      },
    );
    api.listActions({ authorization_status: "PENDING", limit: PAGE }).then(
      (page) => {
        set(setWaiting)(formatWaiting(page.data.length, page.next_cursor !== null));
      },
      () => {
        set(setWaiting)("failed");
      },
    );
    api.getBudget().then(
      (b) => {
        set(setSpend)(formatSpend(b));
      },
      () => {
        set(setSpend)("failed");
      },
    );
    return () => {
      live = false;
    };
  }, [api, now]);

  const w = week === "failed" ? undefined : week;
  return (
    <section className="overview-stats" aria-label="Last 7 days">
      <StatCard
        label="Actions, 7 days"
        reserveTrend
        value={week === "failed" ? "—" : w && String(w.finished)}
        hint={week === "failed" ? dash : undefined}
        trend={
          w && (
            <Sparkline values={w.daily} label={`Finished actions per day: ${w.daily.join(", ")}`} />
          )
        }
      />
      <StatCard
        label="Verified, 7 days"
        reserveTrend
        value={
          week === "failed" ? "—" : w && (w.verifiedBp === null ? null : formatBp(w.verifiedBp))
        }
        hint={
          week === "failed"
            ? dash
            : w?.verifiedBp === null
              ? "Fewer than 5 finished actions"
              : undefined
        }
        trend={
          w && w.dailyBp.filter((b) => b !== null).length >= 2 ? (
            <Sparkline
              values={w.dailyBp}
              label={`Verified share per day: ${w.dailyBp.map((b) => (b === null ? "no finished actions" : formatBp(Number(b)))).join(", ")}`}
            />
          ) : undefined
        }
      />
      <StatCard
        label="Waiting for you"
        value={waiting === "failed" ? "—" : waiting}
        hint={waiting === "failed" ? dash : "now"}
      />
      <StatCard
        label="Spent"
        value={spend === "failed" ? "—" : spend === undefined ? undefined : (spend?.value ?? null)}
        hint={spend === "failed" ? dash : spend?.hint}
      />
    </section>
  );
}

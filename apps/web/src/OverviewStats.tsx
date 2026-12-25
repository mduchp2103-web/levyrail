import { useEffect, useState } from "react";
import { ACTIVITY_PATH, activityOn } from "./activity-path.js";
import { isDefiniteRefusal } from "./api.js";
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
import { Link } from "./router.js";
import { BUDGETS_PATH } from "./routes.js";
import { Sparkline } from "./ui/Sparkline.js";
import { StatCard } from "./ui/StatCard.js";
import type { VerifiedRateApi } from "./verified-rate.js";

export type OverviewStatsApi = Pick<PlannedApi, "listActions"> & BudgetApi & VerifiedRateApi;

/** A read in flight (undefined), done, or failed ("failed": the card shows "—", never 0). */
type Read<T> = T | undefined | "failed";

const PAGE = 50;
const NOT_READ = "This figure could not be read just now.";
/** The reason as visible text too: a title cannot be read by touch (C12 8018237785, option b). */
const WHY = ": could not be read just now";

/** "—" with the reason as its tooltip, for a figure that could not be read (coordinator 7829085833). */
const dash = (
  <>
    <abbr title={NOT_READ}>Not available</abbr>
    {WHY}
  </>
);

/** "3 need review", "1 needs review": the count of actions whose outcome is unknown. */
const reviewLine = (r: { count: string; one: boolean }) =>
  `${r.count} ${r.one ? "needs" : "need"} review`;

/**
 * The Overview's four KPI cards (redesign spec v1, data plan 7828338696). Each card has its own
 * read, so one that fails leaves the others standing. The org is the session's (hard rule 2).
 */
export function OverviewStats({ api, now }: { api: OverviewStatsApi; now: () => Date }) {
  const [week, setWeek] = useState<Read<WeekSummary>>(undefined);
  const [waiting, setWaiting] = useState<Read<string>>(undefined);
  // Actions whose outcome is UNKNOWN need a person too (hard rule 5): counted on their own line.
  const [review, setReview] = useState<Read<{ count: string; one: boolean }>>(undefined);
  // "none": the workspace has no budget (404); "several": budgets in more than one currency (400).
  // Both are answers, not faults: the card says so instead of "could not be read" (C7, ops #5).
  const [spend, setSpend] =
    useState<Read<{ value: string; hint: string } | null | "none" | "several">>(undefined);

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
    api.listActions({ execution_status: "UNKNOWN", limit: PAGE }).then(
      (page) => {
        const more = page.next_cursor !== null;
        set(setReview)({
          count: formatWaiting(page.data.length, more),
          one: page.data.length === 1 && !more,
        });
      },
      () => {
        set(setReview)("failed");
      },
    );
    api.getBudget().then(
      (b) => {
        set(setSpend)(formatSpend(b));
      },
      (err: unknown) => {
        if (isDefiniteRefusal(err) && err.problem.code === "not_found") set(setSpend)("none");
        else if (isDefiniteRefusal(err) && err.problem.code === "validation_failed")
          set(setSpend)("several");
        else set(setSpend)("failed");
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
        hint={
          // The review line shows whenever its own read succeeded, whatever the PENDING read did;
          // a failed review read never looks like "none need review" (C9 S1, S2 on #2027).
          review !== undefined && review !== "failed" && review.count !== "0" ? (
            <span className="lr-stat-review">
              {activityOn() ? (
                <Link className="go" to={`${ACTIVITY_PATH}?view=review`}>
                  {reviewLine(review)}
                </Link>
              ) : (
                reviewLine(review)
              )}
            </span>
          ) : waiting === "failed" ? (
            dash
          ) : review === "failed" ? (
            <>
              <abbr title={NOT_READ}>Review count not available</abbr>
              {WHY}
            </>
          ) : (
            "now"
          )
        }
      />
      {spend === "none" || spend === "several" ? (
        <StatCard
          label="Spent"
          value={spend === "none" ? "No budget set" : "Several budgets"}
          hint={
            <Link to={BUDGETS_PATH} className="go">
              {spend === "none" ? "Set one in Budgets" : "One per currency: see Budgets"}
            </Link>
          }
        />
      ) : (
        <StatCard
          label="Spent"
          value={
            spend === "failed" ? "—" : spend === undefined ? undefined : (spend?.value ?? null)
          }
          hint={spend === "failed" ? dash : spend?.hint}
        />
      )}
    </section>
  );
}

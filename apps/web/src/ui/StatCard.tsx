import { type ReactNode, useId } from "react";
import { Skeleton } from "./Skeleton.js";
import "./stat.css";

export interface StatCardProps {
  label: string;
  /**
   * The figure, formatted by the caller (money through packages/money). undefined while loading;
   * null when it is not known yet, shown as "Pending", never as 0 (hard rule 7).
   */
  value: string | null | undefined;
  /** A line under the figure ("of 50.00 USD budget", "3 need you"). */
  hint?: ReactNode;
  /** A Sparkline of the last days. */
  trend?: ReactNode;
  /**
   * The card shows a trend once its data is in: its row is kept from the first paint, so the card
   * does not grow when the data arrives (no layout shift).
   */
  reserveTrend?: boolean;
}

/** One KPI of the Overview row: its name, its figure, a line of context and a trend. */
export function StatCard({ label, value, hint, trend, reserveTrend = false }: StatCardProps) {
  const id = useId();
  const loading = value === undefined;
  return (
    <div className="lr-stat" role="group" aria-labelledby={id} aria-busy={loading || undefined}>
      <p id={id} className="lr-stat-label">
        {label}
      </p>
      <p className="lr-stat-value">
        {loading ? <Skeleton shape="title" width="1/2" /> : (value ?? "Pending")}
      </p>
      {/* The hint line always takes its room, filled or not: the card keeps its height when the
          data arrives (no layout shift). */}
      <p className="lr-stat-hint">{hint}</p>
      {(trend !== undefined || reserveTrend) && <div className="lr-stat-trend">{trend}</div>}
    </div>
  );
}

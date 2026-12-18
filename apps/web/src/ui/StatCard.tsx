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
}

/** One KPI of the Overview row: its name, its figure, a line of context and a trend. */
export function StatCard({ label, value, hint, trend }: StatCardProps) {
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
      {hint !== undefined && <p className="lr-stat-hint">{hint}</p>}
      {trend !== undefined && <div className="lr-stat-trend">{trend}</div>}
    </div>
  );
}

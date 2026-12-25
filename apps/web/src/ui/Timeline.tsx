import type { ReactNode } from "react";
import { Time } from "./Time.js";
import "./timeline.css";

export type StepState = "done" | "current" | "failed" | "unknown" | "pending" | "skipped";

export interface TimelineStep {
  id: string;
  label: string;
  /**
   * The caller decides, from the API: "done" for a read-back step only with stored evidence
   * (hard rule 6), "unknown" when the outcome is not known, "pending" for what has not happened,
   * "skipped" for a step that will not happen because it was never asked for.
   */
  state: StepState;
  /** RFC 3339, shown through ui/Time. Left out when the step has no time yet: none is made up. */
  at?: string;
  /** One line under the label ("Ask a person", "by Ana"). */
  detail?: ReactNode;
  /** A link or a short block that backs the step (the evidence of a read-back). */
  evidence?: ReactNode;
}

const WORDS: Record<StepState, string> = {
  done: "Done",
  current: "In progress",
  failed: "Failed",
  unknown: "Unknown",
  pending: "Not yet",
  skipped: "Not asked for",
};

/** The marker's shape says the state too, so it never rests on colour alone. */
function Marker({ state }: { state: StepState }) {
  return (
    <svg
      className="lr-timeline-marker"
      viewBox="0 0 20 20"
      width="20"
      height="20"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="10" cy="10" r="8" />
      {state === "done" && <path d="m6.5 10.2 2.3 2.3 4.7-4.9" />}
      {state === "failed" && <path d="m7.2 7.2 5.6 5.6m0-5.6-5.6 5.6" />}
      {state === "unknown" && <path d="M10 6.2v4.6M10 13.6v.1" />}
      {state === "current" && <circle cx="10" cy="10" r="3" className="lr-timeline-dot" />}
      {state === "skipped" && <path d="M6.5 10h7" />}
    </svg>
  );
}

/**
 * The steps of one action, in order (redesign spec v1, Receipt: proposed → policy → approved →
 * executed → read back → signed → anchored). An ordered list; each step says its state in words
 * (visually hidden), shows it by a marker shape and tone, and carries its time, a detail line and
 * an evidence slot. The connector between markers is drawn in CSS and carries no meaning.
 */
export function Timeline({
  label,
  steps,
  now,
}: {
  label: string;
  steps: readonly TimelineStep[];
  /** For tests and a page that reads its clock once; defaults to the time of render. */
  now?: number;
}) {
  return (
    <ol className="lr-timeline" aria-label={label}>
      {steps.map((s) => (
        <li
          key={s.id}
          className="lr-timeline-step"
          data-step={s.id}
          data-state={s.state}
          aria-current={s.state === "current" ? "step" : undefined}
        >
          <Marker state={s.state} />
          <div className="lr-timeline-body">
            <p className="lr-timeline-head">
              <span className="lr-visually-hidden">{WORDS[s.state]}: </span>
              <span className="lr-timeline-label">{s.label}</span>
              {s.at !== undefined && (
                <span className="lr-timeline-time">
                  {now === undefined ? <Time at={s.at} /> : <Time at={s.at} now={now} />}
                </span>
              )}
            </p>
            {s.detail !== undefined && <p className="lr-timeline-detail">{s.detail}</p>}
            {s.evidence !== undefined && <div className="lr-timeline-evidence">{s.evidence}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

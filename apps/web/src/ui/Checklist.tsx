import { type ReactNode, useId } from "react";
import "./checklist.css";

export interface ChecklistStep {
  id: string;
  label: string;
  done: boolean;
  /** For a step not done yet: the link or button that does it. */
  action?: ReactNode;
}

export interface ChecklistProps {
  title: string;
  steps: readonly ChecklistStep[];
  /** A page keeps one h1; the Overview's cards are h2. */
  headingLevel?: 2 | 3;
}

/**
 * The setup checklist of the Overview: how many steps are done, each step with its state, and the
 * next one to do marked and carrying its action. The caller hides the card once every step is done.
 */
export function Checklist({ title, steps, headingLevel = 2 }: ChecklistProps) {
  const id = useId();
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const done = steps.filter((s) => s.done).length;
  const next = steps.find((s) => !s.done);
  const share = steps.length === 0 ? 0 : Math.floor((done * 100) / steps.length);
  return (
    <section className="lr-checklist" aria-labelledby={id}>
      <div className="lr-checklist-head">
        <Heading id={id} className="lr-checklist-title">
          {title}
        </Heading>
        <p className="lr-checklist-count">{`${String(done)} of ${String(steps.length)} done`}</p>
      </div>
      {/* An SVG attribute, not a style: the CSP allows no inline style. */}
      <svg
        className="lr-checklist-bar"
        viewBox="0 0 100 4"
        preserveAspectRatio="none"
        aria-hidden="true"
        focusable="false"
      >
        <rect className="lr-checklist-track" width="100" height="4" rx="2" />
        {share > 0 && <rect className="lr-checklist-fill" width={share} height="4" rx="2" />}
      </svg>
      <ol className="lr-checklist-steps">
        {steps.map((s) => (
          <li
            key={s.id}
            className="lr-checklist-step"
            data-done={s.done ? "" : undefined}
            data-next={s === next ? "" : undefined}
          >
            <span className="lr-checklist-mark" aria-hidden="true">
              {s.done && (
                <svg viewBox="0 0 16 16" width="12" height="12" focusable="false">
                  <path d="m3.5 8.5 3 3 6-7" />
                </svg>
              )}
            </span>
            <span className="lr-checklist-label">
              <span className="lr-visually-hidden">{s.done ? "Done: " : "To do: "}</span>
              {s.label}
            </span>
            {!s.done && s.action !== undefined && (
              <span className="lr-checklist-action">{s.action}</span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

import type { ReactNode } from "react";
import "./empty.css";

export type EmptyArt = "list" | "receipt" | "plug";

export interface EmptyStateProps {
  /** One sentence: what is missing and why it matters. */
  message: ReactNode;
  /** The one primary action that fills the view (a Button or a link styled as one). */
  action?: ReactNode;
  /** The picture above the sentence; decorative, hidden from assistive technology. */
  art?: EmptyArt;
}

/** Line drawings, 64 × 48, drawn in the current colour so the theme sets them. */
const ART: Record<EmptyArt, ReactNode> = {
  list: (
    <>
      <rect x="10" y="6" width="44" height="36" rx="6" />
      <path d="M20 17h24M20 24h18M20 31h12" />
    </>
  ),
  receipt: (
    <>
      <path d="M18 4h28v40l-4.7-3-4.6 3-4.7-3-4.7 3-4.6-3L18 44z" />
      <path d="M25 15h14M25 22h14M25 29h8" />
    </>
  ),
  plug: (
    <>
      <path d="M26 6v10M38 6v10M20 16h24v8a12 12 0 0 1-24 0z" />
      <path d="M32 36v8" />
    </>
  ),
};

/**
 * A view with nothing in it yet: a quiet picture, one sentence and the action that fills it.
 * Inside a Card or a page; it centres itself and keeps its sentence to 60ch (inside the spec's
 * 70ch cap, which the test pins).
 *
 * New screens and screens moving to the spec v1 shell use this one. apps/web/src/EmptyState.tsx
 * (a different API) stays only for the screens not moved yet, and goes once they have moved.
 */
export function EmptyState({ message, action, art = "list" }: EmptyStateProps) {
  return (
    <div className="lr-empty">
      <svg
        className="lr-empty-art"
        viewBox="0 0 64 48"
        width="64"
        height="48"
        aria-hidden="true"
        focusable="false"
      >
        {ART[art]}
      </svg>
      <p className="lr-empty-message">{message}</p>
      {action !== undefined && <div className="lr-empty-action">{action}</div>}
    </div>
  );
}

import type { ReactNode } from "react";

export type Tone = "success" | "warning" | "info" | "danger" | "neutral";

/**
 * The tone of a state word from the API (authorization, execution, verification). The word is
 * always shown: colour never carries the meaning alone. Only VERIFIED and AUTHORIZED are green:
 * an executor's SUCCEEDED is not verification (hard rule 6), so it is info, and UNKNOWN is a
 * warning. A state this table does not know is neutral, never green.
 */
const TONES: Readonly<Record<string, Tone>> = {
  VERIFIED: "success",
  AUTHORIZED: "success",
  SUCCEEDED: "info",
  QUEUED: "info",
  DISPATCHING: "info",
  PENDING: "warning",
  UNKNOWN: "warning",
  DENIED: "danger",
  REJECTED: "danger",
  FAILED: "danger",
  NOT_STARTED: "neutral",
  NOT_CHECKED: "neutral",
  INVALIDATED: "neutral",
  EXPIRED: "neutral",
  CANCELLED: "neutral",
};

export function statusTone(status: string): Tone {
  return Object.hasOwn(TONES, status) ? (TONES[status] ?? "neutral") : "neutral";
}

/** The states whose automatic word reads poorly to a first user. */
const LABELS: Readonly<Record<string, string>> = {
  NOT_STARTED: "Not run yet",
  NOT_APPLICABLE: "Does not apply",
  // C9 (ops #4 8054975809, 8060275903): a bare "Unknown" reads like a missing value (rule 5),
  // and "Denied" alone does not say the policy refused it, unlike REJECTED, which a person does.
  DISPATCHING: "Sending",
  UNKNOWN: "Outcome unknown",
  DENIED: "Denied by policy",
};

/** NOT_CHECKED → "Not checked"; a state in LABELS reads as written there. */
export function statusLabel(status: string): string {
  if (Object.hasOwn(LABELS, status)) return LABELS[status] ?? status;
  const words = status.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={`lr-badge lr-badge--${tone}`}>
      <span className="lr-badge-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

/** A state from the API as a pill: its tone from the table above, its word as given or readable. */
export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return <Badge tone={statusTone(status)}>{label ?? statusLabel(status)}</Badge>;
}

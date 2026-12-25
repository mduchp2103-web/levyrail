import { StatusBadge } from "./ui/Badge.js";

/**
 * A VERIFIED the receipt does not back reads as UNKNOWN, so it takes UNKNOWN's tone, not success.
 * The pill carries the state word only; the reason goes on its own line under it, as a pill does
 * not wrap and a phone must not scroll sideways (C12 V1 on #1639).
 */
export function VerificationBadge({
  status,
  label,
  words = false,
}: {
  status: string;
  label: string;
  /**
   * The pill reads the state in words (`statusLabel`), as the badges beside it do; the code stays
   * in the cell's `data-status`. The action page sets it (C9, C12 on ops #5); the receipt keeps
   * the codes until its own change.
   */
  words?: boolean;
}) {
  if (label === status)
    return words ? <StatusBadge status={status} /> : <StatusBadge status={status} label={status} />;
  const reason = label.startsWith("UNKNOWN ") ? label.slice("UNKNOWN ".length) : label;
  return (
    <>
      {words ? <StatusBadge status="UNKNOWN" /> : <StatusBadge status="UNKNOWN" label="UNKNOWN" />}{" "}
      <span className="lr-state-reason">{reason}</span>
    </>
  );
}

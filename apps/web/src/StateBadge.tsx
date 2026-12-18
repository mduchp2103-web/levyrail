import { StatusBadge } from "./ui/Badge.js";

/**
 * A VERIFIED the receipt does not back reads as UNKNOWN, so it takes UNKNOWN's tone, not success.
 * The pill carries the state word only; the reason goes on its own line under it, as a pill does
 * not wrap and a phone must not scroll sideways (C12 V1 on #1639).
 */
export function VerificationBadge({ status, label }: { status: string; label: string }) {
  if (label === status) return <StatusBadge status={status} label={status} />;
  const reason = label.startsWith("UNKNOWN ") ? label.slice("UNKNOWN ".length) : label;
  return (
    <>
      <StatusBadge status="UNKNOWN" label="UNKNOWN" />{" "}
      <span className="lr-state-reason">{reason}</span>
    </>
  );
}

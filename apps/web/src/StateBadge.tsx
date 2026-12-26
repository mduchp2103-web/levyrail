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
  code = false,
}: {
  status: string;
  label: string;
  /**
   * The pill reads the state in words (`statusLabel`), as the badges beside it do; the code stays
   * in the cell's `data-status`. The action page sets it (C9, C12 on ops #5); the receipt keeps
   * the codes until its own change.
   */
  words?: boolean;
  /** On the receipt, the API's own code follows the pill in small mono (C12 8067116765). */
  code?: boolean;
}) {
  const shown = code ? <StateCode code={status} /> : null;
  if (label === status)
    return (
      <>
        {words ? <StatusBadge status={status} /> : <StatusBadge status={status} label={status} />}
        {shown}
      </>
    );
  const reason = label.startsWith("UNKNOWN ") ? label.slice("UNKNOWN ".length) : label;
  // Beside the pill, what the page asserts, not the API's claim: no visible VERIFIED next to a
  // state that is not verified (hard rule 6; C9 8067315236, C12 8067436191). The reason names it.
  return (
    <>
      {words ? <StatusBadge status="UNKNOWN" /> : <StatusBadge status="UNKNOWN" label="UNKNOWN" />}
      {code && <StateCode code="UNKNOWN" />} <span className="lr-state-reason">{reason}</span>
    </>
  );
}

/**
 * The API's code for a state, after the pill in words: the receipt is the record a person checks
 * against the signed JSON, so the code stays visible as real text (C12 8067116765).
 */
export function StateCode({ code }: { code: string }) {
  return (
    <>
      {" "}
      <code className="receipt-state-code">{code}</code>
    </>
  );
}

/**
 * Web v3, the approval page's facts (C12's approval.html): money with thousands grouping, the end
 * of the offer as an absolute UTC time, and why the action waits, from the receipt's own `policy`
 * block. Only what the API serves; nothing is invented (8101270450).
 */

const DECIMAL = /^(-?)([0-9]+)(\.[0-9]+)?$/;

/**
 * "2500.00" → "2,500.00": a display step after `formatMicros`, on the string only, so nothing is
 * rounded and no amount passes through `number` (hard rule 1). Anything else is returned as it is.
 */
export function groupThousands(decimal: string): string {
  const m = DECIMAL.exec(decimal);
  if (m === null) return decimal;
  const [, sign = "", whole = "", fraction = ""] = m;
  return `${sign}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * When the offer ends: the absolute UTC time (with the date when it is not today's), and the time
 * left as words. Null when there is no end or it cannot be read.
 */
export function offerEnds(
  expiresAt: string | null | undefined,
  now: Date,
): { at: string; left: string | null } | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  const end = new Date(expiresAt);
  if (Number.isNaN(end.getTime())) return null;
  const time = `${pad(end.getUTCHours())}:${pad(end.getUTCMinutes())} UTC`;
  const sameDay = end.toISOString().slice(0, 10) === now.toISOString().slice(0, 10);
  const year = end.getUTCFullYear() === now.getUTCFullYear() ? "" : ` ${end.getUTCFullYear()}`;
  const at = sameDay ? time : `${end.getUTCDate()} ${MONTHS[end.getUTCMonth()]}${year} ${time}`;
  const minutes = Math.floor((end.getTime() - now.getTime()) / 60_000);
  // Minutes under an hour, hours under a day, whole days up to 30, then nothing: the absolute
  // time alone (C12 8103041273). Floored, so the time left is never overstated.
  const days = Math.floor(minutes / 1440);
  const left =
    minutes <= 0
      ? "Time is up: this version can no longer be approved."
      : minutes < 60
        ? `${minutes} min left`
        : minutes < 1440
          ? `${Math.floor(minutes / 60)} h left`
          : days <= 30
            ? `in ${days} ${days === 1 ? "day" : "days"}`
            : null;
  return { at, left };
}

/** The receipt's policy block, as far as these words read it. */
export interface PolicyDecision {
  version: number | null;
  decision: string;
  matched_rules: readonly string[];
  document_hash: string | null;
  reason?: string;
}

/** One line of "Why it waits"; a rule id stands apart, so the page shows it in code style (C9). */
export type WaitReason =
  { text: string; rule?: undefined } | { text: string; rule: string; after: string };

/** Why the action waits for a person, in the receipt's own terms; nothing for any other decision. */
export function whyItWaits(policy: PolicyDecision | undefined): readonly WaitReason[] {
  if (policy === undefined || policy.decision !== "REQUIRE_APPROVAL") return [];
  if (policy.reason === "no_policy" || policy.version === null)
    return [{ text: "No policy is set, so every action waits for a person." }];
  const v = `Policy version ${policy.version}`;
  if (policy.matched_rules.length === 0)
    return [{ text: `${v}: no rule allowed it, so it waits for a person by default.` }];
  return policy.matched_rules.map((rule) => ({
    text: `${v}: rule `,
    rule,
    after: " asks for a person.",
  }));
}

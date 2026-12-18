import "./ui.css";

/**
 * A point in time as people read it in a list (spec v1: "relative time with absolute on hover").
 * The words say how long ago or until; the exact time, in UTC, is in `title` and `dateTime`.
 * Computed once per render: it does not tick, so nothing in a table moves while it is read.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const words = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

const day = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

/** "18 Dec 2026, 06:41 UTC". */
export function absoluteUtc(iso: string): string {
  const d = new Date(iso);
  return `${day(d)}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "just now", "2 minutes ago", "in 2 hours", "yesterday"; a week or more away reads as the date. */
export function relative(iso: string, now: number): string {
  const t = Date.parse(iso);
  const diff = t - now;
  const away = Math.abs(diff);
  if (away < 45_000) return "just now";
  // Round the size, then put the sign back: Math.round(-1.5) is -1, which would make 90 s ago
  // "1 minute ago" but 90 s ahead "in 2 minutes".
  const n = (unit: number) => Math.sign(diff) * Math.round(away / unit);
  if (away < 45 * MINUTE) return words.format(n(MINUTE), "minute");
  if (away < 22 * HOUR) return words.format(n(HOUR), "hour");
  if (away < 7 * DAY) return words.format(n(DAY), "day");
  return day(new Date(t));
}

export function Time({ at, now = Date.now() }: { at: string; now?: number }) {
  if (Number.isNaN(Date.parse(at))) return <span className="lr-time">time unknown</span>;
  return (
    <time className="lr-time" dateTime={at} title={absoluteUtc(at)}>
      {relative(at, now)}
    </time>
  );
}

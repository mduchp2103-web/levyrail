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
// What the API sends (RFC 3339, as in packages/contracts/src/events.ts). Date.parse alone also
// takes "1", "Dec 18" or a time with no zone, and would show them as confident wrong dates.
const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;
// Date.parse rolls a day that does not exist into the next month ("2026-02-30" reads 2 Mar), and
// T24:00 into the next day (T18, ops #2 8053643508), so each field is checked against its range.
// An offset is kept, so no round-trip through UTC: that would refuse a valid "+02:00" near midnight.
const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysIn = (y: number, m: number) =>
  m === 2 ? (leap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
const readable = (iso: string): boolean => {
  const f = RFC3339.exec(iso);
  if (f === null || Number.isNaN(Date.parse(iso))) return false;
  const [y, mo, d, h, mi, sec, oh, om] = [1, 2, 3, 4, 5, 6, 8, 9].map((i) => Number(f[i] ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return (
    mo >= 1 &&
    mo <= 12 &&
    d >= 1 &&
    d <= daysIn(y, mo) &&
    h <= 23 &&
    mi <= 59 &&
    sec <= 59 &&
    oh <= 23 &&
    om <= 59
  );
};

const day = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

/** "18 Dec 2026, 06:41 UTC". */
export function absoluteUtc(iso: string): string {
  const d = new Date(iso);
  return `${day(d)}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/**
 * The same text as `absoluteUtc` for places that need a string (a sentence, an alert row): a value
 * that is no RFC 3339 instant is returned as given, never as a confident wrong date.
 */
export const utcText = (at: string): string => (readable(at) ? absoluteUtc(at) : at);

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

/**
 * The exact time is in `title` for mouse users and in visually hidden text for everyone else
 * (keyboard, touch, screen readers), so "3 hours ago" never stands without its instant.
 */
export function Time({
  at,
  now = Date.now(),
  exact: shown = false,
}: {
  at: string;
  now?: number;
  /**
   * Show the exact instant in sight, beside the words (R10-F8): for a deadline such as "Offer
   * ends", whose words do not tick on an open tab and which a phone cannot hover.
   */
  exact?: boolean;
}) {
  if (!readable(at)) return <span className="lr-time">time unknown</span>;
  const exact = absoluteUtc(at);
  return (
    // With the instant in sight, the line may break before " · ", never inside either part, so a
    // narrow table cell does not scroll (C7's nit on #2713, C12 8146491570).
    <time className={shown ? "lr-time lr-time--exact" : "lr-time"} dateTime={at} title={exact}>
      {shown ? <span className="lr-time-words">{relative(at, now)}</span> : relative(at, now)}
      {shown ? (
        <>
          {" "}
          <span className="lr-time-exact">· {exact}</span>
        </>
      ) : (
        <span className="lr-visually-hidden">, {exact}</span>
      )}
    </time>
  );
}

/**
 * A record's time, exact and readable ("18 Dec 2026, 06:41 UTC"): on a receipt or a report the
 * instant itself is the content, so there is no relative word and no `title`. The same check as
 * `Time`: a value that is no RFC 3339 instant is shown as given, never as a confident wrong date.
 */
export function AbsoluteTime({ at }: { at: string }) {
  return readable(at) ? <time dateTime={at}>{absoluteUtc(at)}</time> : <span>{at}</span>;
}

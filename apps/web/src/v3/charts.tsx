/**
 * Charts, three kinds only (C12's sheet, part 8): a line for a count over days, stacked bars for
 * verdicts a day, and the cumulative spend with its held part hatched and the limit dashed.
 *
 * - Drawn only from totals the API adds up, never from one page of a list.
 * - No axis lines, no grid: the first and last date under the chart.
 * - A gap in the data is a gap in the line, never a zero. With no data the chart's place says
 *   "No data yet" in words, at the same height.
 * - The drawing is aria-hidden; a visually hidden table holds the same numbers.
 * - Money stays bigint micro-units; only the drawing's coordinates become numbers.
 */
import { type ReactNode, useId } from "react";
import "./parts.css";

const W = 320;

/** "2026-12-13" → "13 Dec" (UTC, as every date of the dashboard). */
export function shortDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

function Frame({
  title,
  value,
  sub,
  height,
  first,
  last,
  table,
  empty,
  legend,
  ends,
  children,
}: {
  title: string;
  value?: ReactNode;
  sub?: ReactNode;
  height: number;
  first: string | undefined;
  last: string | undefined;
  table: ReactNode;
  empty: boolean;
  legend?: ReactNode;
  /** A figure after each end's day ("29 Nov · 119"), for a line not drawn from 0. */
  ends?: readonly [string, string] | undefined;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <figure className="v3-chart" aria-labelledby={id}>
      <figcaption id={id} className="v3-chart-title">
        {title}
      </figcaption>
      {value !== undefined && (
        <p className="v3-chart-value">
          {value}
          {sub !== undefined && <span className="v3-chart-sub"> {sub}</span>}
        </p>
      )}
      {empty ? (
        <p className="v3-chart-empty" style={{ height }}>
          No data yet
        </p>
      ) : (
        <>
          <svg
            className="v3-chart-svg"
            viewBox={`0 0 ${String(W)} ${String(height)}`}
            preserveAspectRatio="none"
            height={height}
            aria-hidden="true"
            focusable="false"
          >
            {children}
          </svg>
          <p className="v3-chart-ends" aria-hidden="true">
            <span>
              {first === undefined ? "" : shortDay(first)}
              {ends !== undefined && ` · ${ends[0]}`}
            </span>
            <span>
              {last === undefined ? "" : shortDay(last)}
              {ends !== undefined && ` · ${ends[1]}`}
            </span>
          </p>
          {legend}
          <div className="lr-visually-hidden">{table}</div>
        </>
      )}
    </figure>
  );
}

/**
 * Segments of a line, broken at each null (a gap, never a zero). `floor` is the value drawn at
 * the bottom: 0 by default; a running total is drawn from its smallest value, or growth looks flat.
 */
export function lineSegments(
  values: readonly (number | null)[],
  height: number,
  pad = 2,
  floor = 0,
): string[] {
  const known = values.filter((v): v is number => v !== null);
  const span = Math.max(1, Math.max(floor, ...known) - floor);
  const step = values.length > 1 ? W / (values.length - 1) : 0;
  const segs: string[] = [];
  let cur: string[] = [];
  values.forEach((v, i) => {
    if (v === null) {
      if (cur.length > 0) segs.push(cur.join(" "));
      cur = [];
      return;
    }
    const x = values.length > 1 ? i * step : W / 2;
    const y = height - pad - ((v - floor) / span) * (height - 2 * pad);
    cur.push(`${cur.length === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`);
  });
  if (cur.length > 0) segs.push(cur.join(" "));
  return segs;
}

/** A count over days: one 1.5px line with a soft fill. */
export function LineChart({
  title,
  value,
  sub,
  days,
  values,
  unit = "actions",
  height = 56,
  fromFirst = false,
}: {
  title: string;
  value?: ReactNode;
  sub?: ReactNode;
  /** ISO days, oldest first, one per value. */
  days: readonly string[];
  /** null where the API served no figure for that day. */
  values: readonly (number | null)[];
  unit?: string;
  height?: number;
  /** A running total: drawn from its smallest value (its first, as it only grows), with both end values written under it. */
  fromFirst?: boolean;
}) {
  const empty = values.every((v) => v === null);
  const known = values.filter((v): v is number => v !== null);
  const firstValue = known[0];
  const lastValue = known[known.length - 1];
  const segs = lineSegments(values, height, 2, fromFirst ? Math.min(...known) : 0);
  const ends =
    fromFirst && firstValue !== undefined && lastValue !== undefined
      ? ([firstValue.toLocaleString("en-GB"), lastValue.toLocaleString("en-GB")] as const)
      : undefined;
  return (
    <Frame
      title={title}
      value={value}
      sub={sub}
      height={height}
      first={days[0]}
      last={days[days.length - 1]}
      empty={empty}
      ends={ends}
      table={
        <table tabIndex={0} aria-label={title}>
          <caption>{title}</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">{unit}</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d, i) => (
              <tr key={d}>
                <th scope="row">{shortDay(d)}</th>
                <td>{values[i] === null || values[i] === undefined ? "no data" : values[i]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    >
      {segs.map((d) => (
        <path key={d} d={d} className="v3-line" />
      ))}
    </Frame>
  );
}

export interface VerdictDay {
  day: string;
  /** A count for each kind's key, as the API added it up. */
  counts: Readonly<Record<string, number>>;
}
/** A kind of verdict: its key in `counts`, its word, its tone for the bar's colour. */
export type VerdictKind = readonly [
  key: string,
  word: string,
  tone: "success" | "info" | "neutral" | "warning" | "danger",
];
/** C12's sheet: the evidence words of round 3. */
export const EVIDENCE_KINDS: readonly VerdictKind[] = [
  ["verified", "Verified", "success"],
  ["observed", "Observed", "info"],
  ["self_reported", "Self-reported", "neutral"],
  ["unknown", "Unknown", "warning"],
];

/** Verdicts a day, stacked; pressing a day filters the page below to it. */
export function VerdictBars({
  title,
  value,
  sub,
  days,
  kinds = EVIDENCE_KINDS,
  height = 56,
  onPick,
  picked,
}: {
  title: string;
  value?: ReactNode;
  sub?: ReactNode;
  days: readonly (VerdictDay | null)[];
  kinds?: readonly VerdictKind[];
  height?: number;
  onPick?: (day: string) => void;
  picked?: string | null;
}) {
  const known = days.filter((d): d is VerdictDay => d !== null);
  const n0 = (d: VerdictDay, k: string) => d.counts[k] ?? 0;
  const total = (d: VerdictDay) => kinds.reduce((t, [k]) => t + n0(d, k), 0);
  const max = Math.max(1, ...known.map(total));
  const n = Math.max(1, days.length);
  const slot = W / n;
  const bar = Math.max(2, slot * 0.7);
  return (
    <div className="v3-chart-wrap">
      <Frame
        title={title}
        value={value}
        sub={sub}
        height={height}
        first={known[0]?.day}
        last={known[known.length - 1]?.day}
        empty={known.length === 0}
        legend={
          <ul className="v3-legend" aria-hidden="true">
            {kinds.map(([k, w, tone]) => (
              <li key={k} data-tone={tone}>
                {w}
              </li>
            ))}
          </ul>
        }
        table={
          <table tabIndex={0} aria-label={title}>
            <caption>{title}</caption>
            <thead>
              <tr>
                <th scope="col">Day</th>
                {kinds.map(([k, w]) => (
                  <th key={k} scope="col">
                    {w}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {known.map((d) => (
                <tr key={d.day}>
                  <th scope="row">{shortDay(d.day)}</th>
                  {kinds.map(([k]) => (
                    <td key={k}>{n0(d, k)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        }
      >
        {days.map((d, i) => {
          if (d === null) return null;
          let y = height;
          const x = i * slot + (slot - bar) / 2;
          return (
            <g key={d.day} data-picked={picked === d.day || undefined}>
              {kinds.map(([k, , tone]) => {
                const h = (n0(d, k) / max) * height;
                y -= h;
                return h > 0 ? (
                  <rect key={k} x={x} y={y} width={bar} height={h} data-tone={tone} />
                ) : null;
              })}
            </g>
          );
        })}
      </Frame>
      {onPick !== undefined && known.length > 0 && (
        <div className="v3-chart-days" role="group" aria-label={`${title}: filter to a day`}>
          {known.map((d) => (
            <button
              key={d.day}
              type="button"
              aria-pressed={picked === d.day}
              onClick={() => {
                onPick(d.day);
              }}
            >
              {shortDay(d.day)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The month's spend so far, cumulative, then the held part hatched after it, and the limit dashed.
 * `spent` is the settled total at the end of each day (bigint micro-units), null where not served.
 */
export function SpendChart({
  title,
  value,
  sub,
  days,
  spent,
  held,
  limit,
  format,
  height = 56,
}: {
  title: string;
  value?: ReactNode;
  sub?: ReactNode;
  days: readonly string[];
  spent: readonly (bigint | null)[];
  held: bigint;
  limit: bigint | null;
  /** micro-units → display text, from packages/money (the only place that rounds). */
  format: (micros: bigint) => string;
  height?: number;
}) {
  const known = spent.filter((v): v is bigint => v !== null);
  const lastSpent = known[known.length - 1] ?? 0n;
  let max = lastSpent + held;
  if (limit !== null && limit > max) max = limit;
  if (max <= 0n) max = 1n;
  // A ratio to the drawing's height, in thousandths: the only step from money to a number.
  const y = (v: bigint) => height - (Number((v * 1000n) / max) / 1000) * (height - 4);
  const step = spent.length > 1 ? W / (spent.length - 1) : W;
  const segs: string[] = [];
  let cur: string[] = [];
  let lastX = 0;
  spent.forEach((v, i) => {
    if (v === null) {
      if (cur.length > 0) segs.push(cur.join(" "));
      cur = [];
      return;
    }
    lastX = i * step;
    cur.push(`${cur.length === 0 ? "M" : "L"}${lastX.toFixed(1)} ${y(v).toFixed(1)}`);
  });
  if (cur.length > 0) segs.push(cur.join(" "));
  const hatchId = useId().replace(/:/g, "");
  const heldW = Math.min(24, W - lastX);
  return (
    <Frame
      title={title}
      value={value}
      sub={sub}
      height={height}
      first={days[0]}
      last={days[days.length - 1]}
      empty={known.length === 0}
      table={
        <table tabIndex={0} aria-label={title}>
          <caption>{title}</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Spent so far</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d, i) => {
              const v = spent[i];
              return (
                <tr key={d}>
                  <th scope="row">{shortDay(d)}</th>
                  <td>{v === null || v === undefined ? "no data" : format(v)}</td>
                </tr>
              );
            })}
            <tr>
              <th scope="row">Held, not settled yet</th>
              <td>{format(held)}</td>
            </tr>
            {limit !== null && (
              <tr>
                <th scope="row">Limit</th>
                <td>{format(limit)}</td>
              </tr>
            )}
          </tbody>
        </table>
      }
    >
      <defs>
        <pattern id={hatchId} width="4" height="4" patternUnits="userSpaceOnUse">
          <path d="M0 4 L4 0" className="v3-hatch" />
        </pattern>
      </defs>
      {limit !== null && <line x1="0" x2={W} y1={y(limit)} y2={y(limit)} className="v3-limit" />}
      {segs.map((d) => (
        <path key={d} d={d} className="v3-line v3-line--ink" />
      ))}
      {held > 0n && (
        <rect
          x={Math.max(0, lastX - heldW)}
          y={y(lastSpent + held)}
          width={heldW}
          height={Math.max(1, y(lastSpent) - y(lastSpent + held))}
          fill={`url(#${hatchId})`}
          className="v3-held"
        />
      )}
    </Frame>
  );
}

/** Thousandths of the whole, from micro-units, capped to 0..1000: the meter's widths only. */
export function share(part: bigint, whole: bigint): number {
  if (whole <= 0n || part <= 0n) return 0;
  const t = (part * 1000n) / whole;
  return Number(t > 1000n ? 1000n : t);
}

/**
 * Spent and held against the limit, today's figures with no history (C12's chart list: the budget
 * endpoint serves no per-day spend). The drawing is aria-hidden: the figures beside it are its words.
 */
export function SpendMeter({ spent, held, limit }: { spent: bigint; held: bigint; limit: bigint }) {
  const s = share(spent, limit);
  const h = Math.min(1000 - s, share(held, limit));
  return (
    <div className="v3-meter" aria-hidden="true" data-over={spent + held > limit || undefined}>
      <span className="v3-meter-spent" style={{ width: `${String(s / 10)}%` }} />
      <span className="v3-meter-held" style={{ width: `${String(h / 10)}%` }} />
    </div>
  );
}

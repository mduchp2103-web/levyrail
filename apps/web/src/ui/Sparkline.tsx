import "./stat.css";

const W = 100;
const H = 28;

/** A coordinate with at most two decimals, without trailing zeros (50, 12.5, 3.33). */
const fmt = (n: number) => String(Math.round(n * 100) / 100);

type Point = readonly [x: number, y: number];

/**
 * The runs of known values as points over a width × height box: the first position on the left,
 * the last on the right, the highest value at the top, zero at the bottom. A null is a position
 * with no value (a day with nothing to measure): it breaks the line into runs and is never drawn
 * as zero. The values stay bigint (money is never a JS number): each height is worked out in
 * bigint, to a thousandth of the box, and only that ratio becomes a number, for drawing. Negative
 * values count as zero. Fewer than two known values draw nothing.
 */
function sparklineRuns(
  values: readonly (bigint | null)[],
  width: number,
  height: number,
): Point[][] {
  const known = values.filter((v): v is bigint => v !== null).map((v) => (v < 0n ? 0n : v));
  if (values.length < 2 || known.length < 2) return [];
  const max = known.reduce((m, v) => (v > m ? v : m), 0n);
  const step = width / (values.length - 1);
  const runs: Point[][] = [];
  let run: Point[] = [];
  values.forEach((v, i) => {
    if (v === null) {
      if (run.length > 0) runs.push(run);
      run = [];
      return;
    }
    const c = v < 0n ? 0n : v;
    const ratio = max === 0n ? 0 : Number((c * 1000n) / max) / 1000;
    run.push([i * step, height - ratio * height]);
  });
  if (run.length > 0) runs.push(run);
  return runs;
}

const line = (run: readonly Point[]) =>
  run.map(([x, y], i) => `${i === 0 ? "M" : "L"}${fmt(x)} ${fmt(y)}`).join("") +
  // A value alone between two gaps is still shown: a zero-length segment, drawn as a dot by the
  // line's round cap.
  (run.length === 1 ? "h0" : "");

/** The line through the values as an SVG path (see sparklineRuns); a gap starts a new run. */
export function sparklinePath(
  values: readonly (bigint | null)[],
  width: number,
  height: number,
): string {
  return sparklineRuns(values, width, height).map(line).join("");
}

/** The values alone between gaps, as zero-length segments: drawn as round dots (see the CSS). */
export function sparklineDots(
  values: readonly (bigint | null)[],
  width: number,
  height: number,
): string {
  return sparklineRuns(values, width, height)
    .filter((run) => run.length === 1)
    .map(line)
    .join("");
}

/** The area under each run of two or more values, closed on the bottom edge; gaps stay empty. */
export function sparklineArea(
  values: readonly (bigint | null)[],
  width: number,
  height: number,
): string {
  return sparklineRuns(values, width, height)
    .filter((run) => run.length >= 2)
    .map((run) => {
      const first = run[0] as Point;
      const last = run[run.length - 1] as Point;
      return `${line(run)}L${fmt(last[0])} ${fmt(height)}L${fmt(first[0])} ${fmt(height)}Z`;
    })
    .join("");
}

/**
 * A small trend line (the KPI cards' last 7 days). One image, named by `label`, which says what the
 * line shows in words ("Actions, last 7 days: 12 to 30"); the drawing itself is not read out.
 */
export function Sparkline({
  values,
  label,
}: {
  /** One value per position, oldest first; null where there is nothing to measure (a gap). */
  values: readonly (bigint | null)[];
  label: string;
}) {
  const d = sparklinePath(values, W, H);
  const area = sparklineArea(values, W, H);
  const dots = sparklineDots(values, W, H);
  return (
    <svg
      className="lr-sparkline"
      viewBox={`0 0 ${String(W)} ${String(H)}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      focusable="false"
    >
      {d !== "" && (
        <>
          {area !== "" && <path className="lr-sparkline-area" d={area} />}
          <path className="lr-sparkline-line" d={d} vectorEffect="non-scaling-stroke" />
          {dots !== "" && (
            <path className="lr-sparkline-dot" d={dots} vectorEffect="non-scaling-stroke" />
          )}
        </>
      )}
    </svg>
  );
}

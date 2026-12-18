import "./stat.css";

const W = 100;
const H = 28;

/** A coordinate with at most two decimals, without trailing zeros (50, 12.5, 3.33). */
const fmt = (n: number) => String(Math.round(n * 100) / 100);

/**
 * The line through the values, as an SVG path over a width × height box: the first value on the
 * left, the last on the right, the highest at the top, zero at the bottom. The values stay bigint
 * (money is never a JS number): each height is worked out in bigint, to a thousandth of the box,
 * and only that ratio becomes a number, for drawing. Negative values count as zero.
 */
export function sparklinePath(values: readonly bigint[], width: number, height: number): string {
  if (values.length < 2) return "";
  const clamped = values.map((v) => (v < 0n ? 0n : v));
  const max = clamped.reduce((m, v) => (v > m ? v : m), 0n);
  const step = width / (values.length - 1);
  return clamped
    .map((v, i) => {
      const ratio = max === 0n ? 0 : Number((v * 1000n) / max) / 1000;
      return `${i === 0 ? "M" : "L"}${fmt(i * step)} ${fmt(height - ratio * height)}`;
    })
    .join("");
}

/**
 * A small trend line (the KPI cards' last 7 days). One image, named by `label`, which says what the
 * line shows in words ("Actions, last 7 days: 12 to 30"); the drawing itself is not read out.
 */
export function Sparkline({ values, label }: { values: readonly bigint[]; label: string }) {
  const d = sparklinePath(values, W, H);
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
          <path
            className="lr-sparkline-area"
            d={`${d}L${String(W)} ${String(H)}L0 ${String(H)}Z`}
          />
          <path className="lr-sparkline-line" d={d} vectorEffect="non-scaling-stroke" />
        </>
      )}
    </svg>
  );
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const two = (n: number): string => String(n).padStart(2, "0");

/** `24 Dec 2026, 21:40 UTC`: always UTC and always with the year. */
export const formatTime = (d: Date): string => {
  if (Number.isNaN(d.getTime())) throw new RangeError("not a time");
  const day = `${String(d.getUTCDate())} ${MONTHS[d.getUTCMonth()] ?? ""} ${String(d.getUTCFullYear())}`;
  return `${day}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
};

/** Bytes, with a thin space between thousands. The list holds a size as a string of digits. */
export const formatSize = (digits: string): string => {
  if (!/^(0|[1-9][0-9]*)$/.test(digits)) throw new RangeError("not a size");
  return digits.replace(/\B(?=([0-9]{3})+$)/g, "\u2009");
};

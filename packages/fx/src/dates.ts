const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Throws unless `d` is a real calendar date written YYYY-MM-DD. */
export function assertIsoDate(d: string, what = "date"): string {
  if (!ISO_DATE_RE.test(d) || toDate(d).toISOString().slice(0, 10) !== d) {
    throw new RangeError(`Invalid ${what}: ${JSON.stringify(d)} (expected YYYY-MM-DD)`);
  }
  return d;
}

const toDate = (d: string): Date => new Date(`${d}T00:00:00Z`);

export function addDays(d: string, days: number): string {
  const t = toDate(assertIsoDate(d));
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

/** Splits [from, to] into consecutive windows of at most `maxDays` days. */
export function dateWindows(from: string, to: string, maxDays: number): [string, string][] {
  assertIsoDate(from, "from");
  assertIsoDate(to, "to");
  if (from > to) throw new RangeError(`from (${from}) is after to (${to})`);
  const out: [string, string][] = [];
  for (let start = from; start <= to; start = addDays(start, maxDays)) {
    const end = addDays(start, maxDays - 1);
    out.push([start, end < to ? end : to]);
  }
  return out;
}

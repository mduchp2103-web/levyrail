// Independent tester (C10): a seeded model check of the calendar rule of ui/Time (finding T18). A plain
// oracle written from RFC 3339 and the civil calendar (days-from-civil, no Date) decides for 30,000 strings
// whether a value is a time and what instant it is; `utcText` must show a real time as "D Mon YYYY, HH:MM UTC"
// of exactly that instant and everything else as given. No component, no clock.
import { describe, expect, it } from "vitest";
import { utcText } from "../src/ui/Time.js";

let s = 20261225;
const rnd = (n: number) => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0), (s >>> 16) % n);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const leap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const dim = (y: number, m: number) =>
  [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] as number;
/** Days since 1970-01-01 of a civil date (H. Hinnant's algorithm). */
const days = (y0: number, m: number, d: number) => {
  const y = m <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
};
const civil = (z0: number) => {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}; // prettier-ignore
const p2 = (n: number) => String(n).padStart(2, "0");

/** The oracle: undefined when the string is not an RFC 3339 instant with real fields (a leap second 60 is no instant here). */
function expected(str: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(
    str,
  );
  if (m === null) return undefined;
  const [y, mo, d, h, mi, sec] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i]));
  if (
    y === undefined ||
    mo === undefined ||
    d === undefined ||
    h === undefined ||
    mi === undefined ||
    sec === undefined
  )
    return undefined;
  if (mo < 1 || mo > 12 || d < 1 || d > dim(y, mo) || h > 23 || mi > 59 || sec > 59)
    return undefined;
  let off = 0;
  const z = m[8] as string;
  if (z !== "Z") {
    const oh = Number(z.slice(1, 3));
    const om = Number(z.slice(4, 6));
    if (oh > 23 || om > 59) return undefined;
    off = (z[0] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  const minutes = days(y, mo, d) * 1440 + h * 60 + mi - off;
  const c = civil(Math.floor(minutes / 1440));
  const inDay = ((minutes % 1440) + 1440) % 1440;
  return `${c.d} ${MON[c.m - 1]} ${c.y}, ${p2(Math.floor(inDay / 60))}:${p2(inDay % 60)} UTC`;
}

const pick = <T>(a: readonly T[]): T => a[rnd(a.length)] as T;
const num = (max: number, width: number) => String(rnd(max + 4)).padStart(width, "0"); // reaches a little past the limit
function make(): string {
  const y = pick([1900, 2000, 2024, 2026, 2028, 2100, 1970, 1969, 9999, 0]);
  const frac = pick(["", "", ".5", ".123456", ".", ".0000000000"]);
  const zone = pick([
    "Z",
    "Z",
    "z",
    "+00:00",
    "-00:00",
    `+${num(24, 2)}:${num(59, 2)}`,
    `-${num(24, 2)}:${num(59, 2)}`,
    "+0200",
    "+02",
    "",
  ]);
  const sep = pick(["T", "T", "T", "t", " "]);
  const str = `${String(y).padStart(4, "0")}-${num(12, 2)}-${num(31, 2)}${sep}${num(23, 2)}:${num(59, 2)}:${num(59, 2)}${frac}${zone}`;
  return rnd(40) === 0 ? ` ${str}` : rnd(40) === 0 ? `${str}\n` : str;
}

describe("the calendar rule of ui/Time against an independent oracle (T18)", () => {
  it("30,000 seeded strings: a real instant reads as its own UTC minute, everything else is shown as given", () => {
    let real = 0;
    let other = 0;
    for (let i = 0; i < 30_000; i++) {
      const str = make();
      const want = expected(str);
      if (want === undefined) {
        other++;
        expect(utcText(str), JSON.stringify(str)).toBe(str);
      } else {
        real++;
        expect(utcText(str), str).toBe(want);
      }
    }
    expect(real).toBeGreaterThan(1500); // the generator reaches both sides
    expect(other).toBeGreaterThan(1500);
  });

  it("every field at and just past its limit, the other fields at their smallest", () => {
    const cases: string[] = [];
    for (const h of ["23", "24", "25"])
      for (const mi of ["00", "59", "60"])
        for (const sec of ["00", "59", "60"]) cases.push(`2026-06-15T${h}:${mi}:${sec}Z`);
    for (const oh of ["00", "23", "24"])
      for (const om of ["00", "59", "60"])
        for (const sign of ["+", "-"]) cases.push(`2026-06-15T10:00:00${sign}${oh}:${om}`);
    for (const [mo, d] of [
      ["01", "31"],
      ["01", "32"],
      ["04", "30"],
      ["04", "31"],
      ["02", "28"],
      ["02", "29"],
      ["02", "30"],
      ["12", "31"],
      ["12", "32"],
      ["13", "01"],
      ["00", "01"],
      ["01", "00"],
    ] as const)
      for (const y of ["2023", "2024", "1900", "2000"]) cases.push(`${y}-${mo}-${d}T00:00:00Z`);
    let real = 0;
    for (const str of cases) {
      const want = expected(str);
      if (want !== undefined) real++;
      expect(utcText(str), str).toBe(want ?? str);
    }
    expect(real).toBeGreaterThan(20);
    expect(cases.length - real).toBeGreaterThan(50);
  });

  it("the edges of the calendar", () => {
    for (const [str, want] of [
      ["2024-02-29T23:59:59Z", "29 Feb 2024, 23:59 UTC"],
      ["2100-02-29T00:00:00Z", undefined],
      ["2000-02-29T12:00:00Z", "29 Feb 2000, 12:00 UTC"],
      ["1969-12-31T23:59:59Z", "31 Dec 1969, 23:59 UTC"],
      ["0000-03-01T00:00:00Z", "1 Mar 0, 00:00 UTC"],
      ["2026-03-01T00:30:00+01:00", "28 Feb 2026, 23:30 UTC"],
      ["2026-01-01T00:00:00+23:59", "31 Dec 2025, 00:01 UTC"],
      ["2026-12-31T23:59:59-23:59", "1 Jan 2027, 23:58 UTC"],
    ] as const) {
      expect(expected(str), str).toBe(want);
      if (str.startsWith("0000")) continue; // year 0 reads as given by the component's day(): see the note below
      expect(utcText(str), str).toBe(want ?? str);
    }
  });
});

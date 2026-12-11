import { MEMBER_STATES, memberByIso, memberByVies } from "./countries.js";
import { RATES_2026_12_05_DATA } from "./rates-2026-12-05.js";

/** One entry of a snapshot: a Member State's standard rate as TEDB reported it. */
export interface RateEntry {
  /** ISO code (`GR` for Greece). */
  readonly iso: string;
  /** Percent, exact, canonical decimal: `"25.5"`, `"23"`. Never a number (hard rule 1). */
  readonly standard: string;
  /** The date of the situation TEDB printed for the entry (not the retrieval date). */
  readonly situationOn: string;
}

/** The raw shape of a snapshot file. */
export interface RatesSnapshotData {
  /** The SHA-256 of the TEDB response the snapshot was made from. */
  readonly id: string;
  /** The day it was retrieved, `YYYY-MM-DD`. */
  readonly retrievedOn: string;
  /** Keyed by VIES prefix. */
  readonly countries: Readonly<Record<string, RateEntry>>;
}

export interface RatesSnapshot {
  readonly id: string;
  readonly retrievedOn: string;
  /** By ISO code. */
  rate(iso: string): RateEntry | undefined;
}

/** A snapshot is used only while it is at most this many days older than the settlement (spec §5.2). */
export const RATES_MAX_AGE_DAYS = 120;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CANONICAL_PERCENT = /^(0|[1-9][0-9]?)(\.[0-9]*[1-9])?$/;

const epochDay = (date: string): number => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
const isDate = (s: unknown): s is string =>
  typeof s === "string" && DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/**
 * Checks a snapshot file and returns it. It must hold exactly the 27 Member States, keyed by VIES
 * prefix with the matching ISO code, each with a canonical standard rate below 100 %.
 */
export function loadRates(input: unknown): RatesSnapshot {
  if (typeof input !== "object" || input === null) throw new RangeError("rates: not an object");
  const { id, retrievedOn, countries } = input as Record<string, unknown>;
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
    throw new RangeError("rates: id must be a SHA-256 hex string");
  }
  if (!isDate(retrievedOn)) throw new RangeError("rates: retrievedOn must be YYYY-MM-DD");
  if (typeof countries !== "object" || countries === null) {
    throw new RangeError("rates: countries missing");
  }
  const keys = Object.keys(countries);
  if (keys.length !== MEMBER_STATES.length) {
    throw new RangeError(`rates: expected ${MEMBER_STATES.length} countries, got ${keys.length}`);
  }
  const byIso = new Map<string, RateEntry>();
  for (const key of keys) {
    const member = memberByVies(key);
    if (member === undefined) throw new RangeError(`rates: ${key} is not a VIES prefix of the 27`);
    const e = (countries as Record<string, unknown>)[key] as Record<string, unknown> | null;
    if (typeof e !== "object" || e === null) throw new RangeError(`rates: ${key} is not an object`);
    if (e["iso"] !== member.iso) throw new RangeError(`rates: ${key} must carry iso ${member.iso}`);
    const standard = e["standard"];
    if (typeof standard !== "string" || !CANONICAL_PERCENT.test(standard)) {
      throw new RangeError(`rates: ${key} standard rate is not a canonical percent`);
    }
    if (!isDate(e["situationOn"])) throw new RangeError(`rates: ${key} situationOn is not a date`);
    byIso.set(member.iso, { iso: member.iso, standard, situationOn: e["situationOn"] });
  }
  return { id, retrievedOn, rate: (iso) => (memberByIso(iso) ? byIso.get(iso) : undefined) };
}

/** The snapshot shipped in this package (TEDB, 5 Dec 2026). */
export const RATES: RatesSnapshot = loadRates(RATES_2026_12_05_DATA);

/**
 * Whether a snapshot may be used for a settlement at `asOf` (spec §5.2): retrieved no later than
 * the settlement day and at most 120 days before it. `asOf` is passed in; nothing here reads a clock.
 */
export function ratesAreFresh(rates: RatesSnapshot, asOf: Date): boolean {
  if (Number.isNaN(asOf.getTime())) return false;
  const age = epochDay(asOf.toISOString().slice(0, 10)) - epochDay(rates.retrievedOn);
  return age >= 0 && age <= RATES_MAX_AGE_DAYS;
}

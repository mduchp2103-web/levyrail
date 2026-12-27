/**
 * Audit R10-F1: the money a `levyrail.action.v1` snapshot asks for, in money, for the approval
 * page: the payload's `amount` and the snapshot's `estimate`, each with its currency, through
 * `formatMicros` (hard rule 1: bigint, no rounding). A value that is not a micro-unit amount is
 * left out, never guessed; an estimate that does not apply says so, never 0 (hard rule 7).
 */
import { groupThousands } from "./approval-facts.js";
import { formatMicros } from "./money.js";

const obj = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? { ...v } : null;
const CURRENCY = /^[A-Z]{3}$/;

function money(v: unknown): string | null {
  const m = obj(v);
  if (m === null) return null;
  const { amount_micros: micros, currency } = m;
  if (typeof micros !== "string" || typeof currency !== "string" || !CURRENCY.test(currency))
    return null;
  const shown = formatMicros(micros);
  return shown === null ? null : `${groupThousands(shown)} ${currency}`;
}

/** The rows to show, in order; none for content that is not a generic action snapshot. */
export function askedMoney(content: unknown): readonly (readonly [string, string])[] {
  const c = obj(content);
  if (c === null || c["schema"] !== "levyrail.action.v1") return [];
  const rows: (readonly [string, string])[] = [];
  const amount = money(obj(c["payload"])?.["amount"]);
  if (amount !== null) rows.push(["Amount", amount]);
  const e = obj(c["estimate"]);
  if (e?.["state"] === "not_applicable") rows.push(["Estimate", "not applicable"]);
  else if (e?.["state"] === "known") {
    const estimate = money(e);
    if (estimate !== null) rows.push(["Estimate", estimate]);
  }
  return rows;
}

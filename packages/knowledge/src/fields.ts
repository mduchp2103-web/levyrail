import { equals, parseDecimal } from "@levyrail/money";
import type { QuestionField } from "./questions.js";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** ISO 8601 duration, date part only: P1M, P10Y, P15D, P1Y6M. */
const DURATION = /^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?$/;
const COUNTRY = /^([A-Z]{2}|EU)$/;

/** Why `value` is not valid for `field`, or undefined. `null` is handled by the caller. */
export function fieldProblem(field: QuestionField, value: unknown): string | undefined {
  const values = field.values ?? [];
  switch (field.type) {
    case "enum":
      return typeof value === "string" && values.includes(value)
        ? undefined
        : `must be one of ${values.join(", ")}`;
    case "enum_list":
      return Array.isArray(value) &&
        value.length > 0 &&
        value.every((v) => typeof v === "string" && values.includes(v))
        ? undefined
        : `must be a non-empty list of ${values.join(", ")}`;
    case "decimal":
      if (typeof value !== "string") return 'must be a quoted decimal string, e.g. "0.23"';
      try {
        parseDecimal(value);
        return undefined;
      } catch {
        return `"${value}" is not a valid decimal`;
      }
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be true or false";
    case "date":
      return typeof value === "string" && ISO_DATE.test(value)
        ? undefined
        : "must be a date like 2027-01-01";
    case "duration":
      return typeof value === "string" && DURATION.test(value)
        ? undefined
        : "must be an ISO 8601 duration like P1M or P10Y";
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value)
        ? undefined
        : "must be a whole number";
    case "country_list":
      return Array.isArray(value) && value.every((v) => typeof v === "string" && COUNTRY.test(v))
        ? undefined
        : "must be a list of ISO 3166 alpha-2 codes (or EU)";
    case "text":
      return typeof value === "string" && value.trim().length > 0
        ? undefined
        : "must be a non-empty string";
  }
}

const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
const asSet = (v: unknown): Set<string> =>
  new Set((Array.isArray(v) ? v : []).map((x) => normalize(String(x))));

/** Exact comparison by field type: decimals as fractions, lists as sets. null equals only null. */
export function sameFieldValue(field: QuestionField, a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined)
    return (a ?? null) === (b ?? null);
  switch (field.type) {
    case "decimal":
      try {
        return (
          typeof a === "string" && typeof b === "string" && equals(parseDecimal(a), parseDecimal(b))
        );
      } catch {
        return false;
      }
    case "enum_list":
    case "country_list": {
      const [sa, sb] = [asSet(a), asSet(b)];
      return sa.size === sb.size && [...sa].every((x) => sb.has(x));
    }
    case "text":
      return typeof a === "string" && typeof b === "string" && normalize(a) === normalize(b);
    default:
      return a === b;
  }
}

export interface FieldIssue {
  key: string;
  message: string;
}

/**
 * Checks an answer's fields against the question: every key present (a value, or null with a
 * reason in null_reasons), no unknown key, each value of the right type.
 */
export function checkFields(
  fields: readonly QuestionField[],
  values: Record<string, unknown> | undefined,
  nullReasons: Record<string, string> | undefined,
): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const given = values ?? {};
  const known = new Set(fields.map((f) => f.key));
  for (const key of Object.keys(given)) {
    if (!known.has(key)) issues.push({ key, message: "unknown field for this question" });
  }
  for (const f of fields) {
    if (!(f.key in given)) {
      issues.push({ key: f.key, message: "missing (give a value, or null with a reason)" });
      continue;
    }
    const v = given[f.key];
    if (v === null) {
      if ((nullReasons?.[f.key] ?? "").trim() === "")
        issues.push({ key: f.key, message: "null needs a reason in null_reasons" });
      continue;
    }
    const problem = fieldProblem(f, v);
    if (problem !== undefined) issues.push({ key: f.key, message: problem });
  }
  return issues;
}

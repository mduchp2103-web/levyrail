// The CSV writer of the audit export (ADR-027 §2.8). One function, no library, no I/O. It takes
// strings, booleans and null only: an amount is the integer string of the API and never a JS number
// (hard rule 1), so a number cannot be passed and an exponent cannot be written.
//
// Per field, in this order:
//   1. Hidden text goes first: every control character except tab, the bidirectional controls and
//      marks, the separators, the tag characters and three invisible characters become U+FFFD, so a cell
//      never shows other text than it holds and a row is always one line.
//   2. No formula runs: looking past leading spaces (U+0020, U+00A0, U+3000) and tabs, a field whose
//      first other character is `=`, `+`, `-`, `@` or their full-width forms gets a single quote as
//      its FIRST character; so does a field that starts with a tab.
//   3. The field is wrapped in double quotes, a `"` doubled.
// Rows are joined by CRLF (RFC 4180), the file starts with a UTF-8 byte order mark so a spreadsheet
// reads UTF-8, and the header row goes through the same steps.

/** A cell of the export. `null` is an empty field; a boolean is `true` or `false`. */
export type CsvCell = string | boolean | null;

export const BOM = "\uFEFF";
const REPLACEMENT = "\uFFFD";

// U+0000-U+0008, U+000A-U+001F (tab U+0009 stays), U+007F-U+009F, U+061C, U+200E, U+200F,
// U+2028, U+2029, U+202A-U+202E, U+2066-U+2069, the tag characters U+E0000-U+E007F, and U+200B, U+2060
// and U+FEFF. The joiners U+200C and U+200D stay: emoji and some scripts need them.
// The control characters are the point of this expression (ADR-027 §2.8), so the rule is off for it.
const HIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
/** Characters some importers trim before they look at a field: skipped when looking for a formula. */
const TRIMMED = new Set(["\u0020", "\u00A0", "\u3000", "\t"]);
const FORMULA_START = new Set(["=", "+", "-", "@", "\uFF1D", "\uFF0B", "\uFF0D", "\uFF20"]);

/** One field, safe and quoted (steps 1 to 3 above). */
export function csvField(cell: CsvCell): string {
  if (cell === null) return '""';
  const text = typeof cell === "boolean" ? (cell ? "true" : "false") : cell;
  let s = text.replace(HIDDEN, REPLACEMENT);
  if (s.startsWith("\t")) s = `'${s}`;
  else {
    // for...of walks code points, so a surrogate pair is one character.
    for (const c of s) {
      if (TRIMMED.has(c)) continue;
      if (FORMULA_START.has(c)) s = `'${s}`;
      break;
    }
  }
  return `"${s.replaceAll('"', '""')}"`;
}

/**
 * The whole file: a byte order mark, the header and the rows, every field through `csvField`. A row
 * that does not have as many cells as the header is a defect and throws, never a misaligned file.
 */
export function writeCsv(header: readonly string[], rows: readonly (readonly CsvCell[])[]): string {
  rows.forEach((r, i) => {
    if (r.length !== header.length)
      throw new RangeError(
        `csv row ${String(i)} has ${String(r.length)} cells, the header ${String(header.length)}`,
      );
  });
  return BOM + [csvLine(header), ...rows.map(csvLine)].join("\r\n");
}

/** One row, every field through `csvField`, without its line break. */
export function csvLine(cells: readonly CsvCell[]): string {
  return cells.map(csvField).join(",");
}

/**
 * The two cost cells of a row: the amount (an integer string of micro-units) and its currency.
 * `cost_currency` is empty exactly when the amount is (ADR-027 §2.8): an unknown cost is two empty
 * cells beside `cost_state` `pending`, never `0` (hard rule 7), and an amount without a currency
 * is a defect.
 */
export function costCells(
  amountMicros: string | null,
  currency: string | null,
): readonly [string | null, string | null] {
  if (amountMicros === null) {
    if (currency !== null) throw new RangeError("a currency without an amount");
    return [null, null];
  }
  if (!/^(0|[1-9][0-9]{0,29})$/.test(amountMicros))
    throw new RangeError("an amount is a whole number of micro-units, as a string");
  if (currency === null || currency === "") throw new RangeError("an amount without a currency");
  return [amountMicros, currency];
}

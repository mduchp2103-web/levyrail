// ADR-027 §2.8 and §3.4 (AC-F1 to AC-F5): the CSV writer of the audit export. Pure: no database.
// Proved: every starting character of the formula list, ASCII and full-width, gets the quote, also after
// leading U+0020, U+00A0 and U+3000 (the quote goes first), and a field that starts with a tab gets it;
// a field that starts with CR or LF starts with U+FFFD and is not quoted twice; every character of the
// replacement list becomes U+FFFD (the tag range and the bidirectional marks included) and a line feed
// inside a field never makes a second line; quotes and commas stay in one field and a round trip through
// an RFC 4180 parser gives the cells back apart from the replacements; amounts, counts and times are never
// prefixed; a field of the maximum length and one of only control characters give a well-formed file;
// null is empty and booleans are true and false. The cost cells (the currency empty exactly
// when the amount is, AC-F6) are money semantics and ship with the route, not here.
import { describe, expect, it } from "vitest";
import { type CsvCell, costCells, csvField, writeCsv } from "../src/report-csv.js";

/** A small RFC 4180 reader, written here so the writer is not checked against itself. */
function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] as string;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      row.push(field);
      out.push(row);
      row = [];
      field = "";
      i += 1;
    } else field += c;
  }
  row.push(field);
  out.push(row);
  return out;
}
const inner = (cell: CsvCell): string => csvField(cell).slice(1, -1);

describe("csvField: no formula runs (AC-F1)", () => {
  const starts = ["=", "+", "-", "@", "\uFF1D", "\uFF0B", "\uFF0D", "\uFF20"];

  it("each starting character gets the quote as the first character", () => {
    for (const c of starts) expect(inner(`${c}SUM(A1)`), c).toBe(`'${c}SUM(A1)`);
  });

  it("also after leading U+0020, U+00A0 and U+3000, and tabs: the quote goes before the spaces", () => {
    for (const lead of [" ", "\u00A0", "\u3000", "  \u00A0\u3000", " \t "])
      for (const c of starts)
        expect(inner(`${lead}${c}x`), JSON.stringify(lead) + c).toBe(`'${lead}${c}x`);
  });

  it("a field that starts with a tab gets the quote", () => {
    expect(inner("\tabc")).toBe("'\tabc");
    expect(inner("\t")).toBe("'\t");
  });

  it("an ordinary field, and a start that is only trimmed characters, is left alone", () => {
    expect(inner("hello")).toBe("hello");
    expect(inner("a=b")).toBe("a=b");
    expect(inner("  ")).toBe("  ");
    expect(inner("")).toBe("");
    expect(inner(" text -")).toBe(" text -");
  });

  it("a field that starts with CR or LF starts with U+FFFD and is not quoted twice", () => {
    expect(inner("\r=1")).toBe("\uFFFD=1");
    expect(inner("\n=1")).toBe("\uFFFD=1");
    expect(inner("\r\n@x")).toBe("\uFFFD\uFFFD@x");
  });
});

describe("csvField: hidden text and line breaks (AC-F2)", () => {
  const replaced: number[] = [
    ...Array.from({ length: 9 }, (_, i) => i), // U+0000-U+0008
    ...Array.from({ length: 0x20 - 0x0a }, (_, i) => 0x0a + i), // U+000A-U+001F
    ...Array.from({ length: 0xa0 - 0x7f }, (_, i) => 0x7f + i), // U+007F-U+009F
    0x061c,
    0x200e,
    0x200f,
    0x2028,
    0x2029,
    ...[0x202a, 0x202b, 0x202c, 0x202d, 0x202e],
    ...[0x2066, 0x2067, 0x2068, 0x2069],
    0xe0000,
    0xe0001,
    0xe0020,
    0xe007f,
  ];

  it("every character of the replacement list becomes U+FFFD", () => {
    for (const cp of replaced)
      expect(inner(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe("a\uFFFDb");
  });

  it("tab stays inside a field, and the neighbours of the ranges are not touched", () => {
    expect(inner("a\tb")).toBe("a\tb");
    for (const cp of [0x00a0, 0x00a1, 0x2027, 0x202f, 0x2065, 0x206a, 0xdfff + 1, 0xe0080, 0xdffff])
      expect(inner(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe(
        `a${String.fromCodePoint(cp)}b`,
      );
  });

  it("a line feed or carriage return inside a field never makes a second line", () => {
    const file = writeCsv(["a", "b"], [["x\ny\rz\r\nw\u2028v", "ok"]]);
    expect(file.split("\r\n")).toHaveLength(2);
    expect(parseCsv(file.slice(1))[1]).toEqual(["x\uFFFDy\uFFFDz\uFFFD\uFFFDw\uFFFDv", "ok"]);
  });

  it("a field of only control characters gives a well-formed file (AC-F5)", () => {
    const only = "\u0000\u0001\u001f\u007f\u0085\u202e\u{e0041}";
    const file = writeCsv(["h"], [[only]]);
    expect(parseCsv(file.slice(1))).toEqual([["h"], ["\uFFFD".repeat(7)]]);
  });
});

describe("writeCsv (AC-F3, AC-F4, AC-F5)", () => {
  it("starts with a byte order mark, quotes every field, joins rows by CRLF, no trailing break", () => {
    const file = writeCsv(["a", "b"], [["1", "x"]]);
    expect(file).toBe('\uFEFF"a","b"\r\n"1","x"');
  });

  it("an empty month is the header row only", () => {
    expect(writeCsv(["a", "b"], [])).toBe('\uFEFF"a","b"');
  });

  it("quotes and commas stay inside one field; a round trip gives the cells back", () => {
    const rows: string[][] = [
      ['say "hi", then, go', "plain"],
      ['""', ","],
      ["tab\tinside", "end "],
      ["ünï💥cödé", "日本語"],
    ];
    const file = writeCsv(["c1", "c2"], rows);
    expect(parseCsv(file.slice(1))).toEqual([["c1", "c2"], ...rows]);
  });

  it("amounts, counts and times are never prefixed with a quote", () => {
    const cells = [
      "0",
      "123456789",
      "999999999999999999999999999999",
      "2026-12-17T01:02:03.004Z",
      "42",
    ];
    for (const c of cells) expect(inner(c)).toBe(c);
  });

  it("null is an empty field and booleans are true and false", () => {
    expect(writeCsv(["a", "b", "c"], [[null, true, false]])).toBe(
      '\uFEFF"a","b","c"\r\n"","true","false"',
    );
  });

  it("a field of the maximum length is one well-formed field", () => {
    const long = "x".repeat(100_000);
    const file = writeCsv(["h"], [[long], ['q"'.repeat(5000)]]);
    const parsed = parseCsv(file.slice(1));
    expect(parsed[1]).toEqual([long]);
    expect(parsed[2]).toEqual(['q"'.repeat(5000)]);
  });

  it("a row with the wrong number of cells is a defect, never a misaligned file", () => {
    expect(() => writeCsv(["a", "b"], [["only"]])).toThrow(RangeError);
    expect(() => writeCsv(["a"], [["x", "y"]])).toThrow(RangeError);
  });

  it("the header goes through the same steps", () => {
    expect(writeCsv(["=h", "a\nb"], [])).toBe('\uFEFF"\'=h","a\uFFFDb"');
  });
});

describe("costCells: the currency is empty exactly when the amount is (AC-F6, rule 7)", () => {
  it("an unknown cost is two empty cells, never 0", () => {
    expect(costCells(null, null)).toEqual([null, null]);
  });

  it("an amount comes with its currency, as the integer string it came as", () => {
    expect(costCells("1500000", "USD")).toEqual(["1500000", "USD"]);
    expect(costCells("0", "EUR")).toEqual(["0", "EUR"]);
  });

  it("a currency without an amount, an amount without a currency or not an integer string is a defect", () => {
    expect(() => costCells(null, "USD")).toThrow(RangeError);
    expect(() => costCells("5", null)).toThrow(RangeError);
    expect(() => costCells("5", "")).toThrow(RangeError);
    for (const bad of ["1e6", "-1", "1.5", "01", "", " 5", "1".repeat(31)])
      expect(() => costCells(bad, "USD"), bad).toThrow(RangeError);
  });
});

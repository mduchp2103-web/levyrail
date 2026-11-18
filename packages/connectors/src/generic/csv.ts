import { evidenceKind } from "@levyrail/db";
import { BatchError } from "../types.js";

export interface CsvRecord {
  readonly line: number;
  readonly cells: readonly string[];
}

/**
 * RFC 4180 CSV: comma separator, double-quoted fields with "" escapes, CRLF or LF.
 * Every cell stays a string. `line` is where the record starts (1-based, header is line 1).
 * Fully blank lines are skipped.
 */
export function parseCsv(text: string): CsvRecord[] {
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let line = 1;
  let start = 1;
  let quoted = false;
  let wasQuoted = false;
  const endRecord = () => {
    cells.push(cell);
    if (!(cells.length === 1 && cells[0] === "" && !wasQuoted))
      records.push({ line: start, cells });
    cells = [];
    cell = "";
    wasQuoted = false;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src.charAt(i);
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else {
        if (ch === "\n") line++;
        cell += ch;
      }
    } else if (ch === '"') {
      if (cell !== "") throw new BatchError(`CSV line ${line}: quote inside an unquoted field`);
      quoted = true;
      wasQuoted = true;
    } else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRecord();
      line++;
      start = line;
    } else {
      cell += ch;
    }
  }
  if (quoted) throw new BatchError(`CSV line ${start}: unterminated quoted field`);
  if (cell !== "" || cells.length > 0 || wasQuoted) endRecord();
  return records;
}

export const CSV_EVIDENCE_SOURCE = "seller_csv";

const PLAIN_COLUMNS: ReadonlySet<string> = new Set([
  "external_ref",
  "occurred_at",
  "kind",
  "refund_of",
  "amount",
  "supply_type",
  "asset",
  "buyer.kind",
  "buyer.display_name",
  "buyer.country",
  "buyer.tax_id.jurisdiction",
  "buyer.tax_id.value",
  "buyer.wallet",
  "agent.external_ref",
  "agent.source",
]);
const EVIDENCE_COLUMNS: ReadonlySet<string> = new Set(
  evidenceKind.enumValues.map((k) => `evidence.${k}`),
);
const KEY_COLUMN = /^correlation_keys\.[^.]+$/;
const V1_COLUMNS: ReadonlySet<string> = new Set([
  "asset.code",
  "asset.decimals",
  "buyer.wallet.namespace",
  "buyer.wallet.address",
]);

/** Throws `BatchError` for an unknown or repeated column: a bad header affects every row. */
export function checkHeader(header: readonly string[]): void {
  const seen = new Set<string>();
  for (const col of header) {
    if (seen.has(col)) throw new BatchError(`CSV header: column "${col}" appears twice`);
    seen.add(col);
    if (V1_COLUMNS.has(col)) {
      throw new BatchError(
        `CSV header: column "${col}" is levyrail.generic.v1; use levyrail.generic.v2 columns "asset" (CAIP-19 id, decimals from the asset registry) and "buyer.wallet" (CAIP-10 account)`,
      );
    }
    if (!PLAIN_COLUMNS.has(col) && !EVIDENCE_COLUMNS.has(col) && !KEY_COLUMN.test(col)) {
      throw new BatchError(`CSV header: unknown column "${col}"`);
    }
  }
  if (!seen.has("external_ref"))
    throw new BatchError('CSV header: column "external_ref" is required');
}

type Obj = Record<string, unknown>;

/** Builds the JSON (v2) shape from a CSV row. Empty cells mean "no value". */
export function csvRowToV2(row: Readonly<Record<string, string>>): Obj {
  const out: Obj = {};
  const evidence: Obj[] = [];
  for (const [col, cell] of Object.entries(row)) {
    if (cell === "") continue;
    if (EVIDENCE_COLUMNS.has(col)) {
      evidence.push({
        kind: col.slice("evidence.".length),
        value: cell,
        source: CSV_EVIDENCE_SOURCE,
      });
      continue;
    }
    const value = cell;
    const path = col.startsWith("correlation_keys.")
      ? ["correlation_keys", col.slice("correlation_keys.".length)]
      : col.split(".");
    let node = out;
    path.slice(0, -1).forEach((p) => {
      node[p] ??= {};
      node = node[p] as Obj;
    });
    node[path[path.length - 1] ?? col] = value;
  }
  if (evidence.length > 0) out.evidence = evidence;
  return out;
}

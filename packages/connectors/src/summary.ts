import type { IngestResult, IngestStatus } from "./types.js";

const STATUSES: readonly IngestStatus[] = [
  "created",
  "observed",
  "duplicate",
  "conflict",
  "invalid",
];

export type Summary = Record<IngestStatus, number>;

export function summarize(results: readonly IngestResult[]): Summary {
  const out = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Summary;
  for (const r of results) out[r.status]++;
  return out;
}

/** Plain-text report: a count per status, then one line per problem (by CSV line). */
export function formatReport(results: readonly IngestResult[]): string {
  const s = summarize(results);
  const width = Math.max(...STATUSES.map((k) => k.length));
  const lines = [
    "status     count",
    "---------  -----",
    ...STATUSES.map((k) => `${k.padEnd(width)}  ${String(s[k]).padStart(5)}`),
    "---------  -----",
    `${"total".padEnd(width)}  ${String(results.length).padStart(5)}`,
  ];
  const problems = results.filter((r) => r.status === "invalid" || r.status === "conflict");
  const noted = results.filter((r) => r.warnings.length > 0);
  const where = (r: IngestResult) =>
    `${r.line === undefined ? `#${r.index + 1}` : `line ${r.line}`}${r.externalRef === undefined ? "" : ` (${r.externalRef})`}`;
  if (problems.length > 0) {
    lines.push("", "Errors:");
    for (const r of problems)
      for (const reason of r.reasons) lines.push(`  ${where(r)} ${r.status}: ${reason}`);
  }
  if (noted.length > 0) {
    lines.push("", "Warnings:");
    for (const r of noted) for (const w of r.warnings) lines.push(`  ${where(r)}: ${w}`);
  }
  return lines.join("\n");
}

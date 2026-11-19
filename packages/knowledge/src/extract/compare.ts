import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { equals, parseDecimal } from "@levyrail/money";
import type { Question } from "../questions.js";
import { type KnowledgeDirs, normalizeWhitespace, toYaml } from "./dirs.js";
import { fieldRequiredAt } from "../questions.js";
import { FIELDS_REQUIRED_FROM, type RunAnswer, type RunFile, promptGeneration } from "./runs.js";
import { sameFieldValue } from "../fields.js";

export type Outcome = "agree" | "disagree" | "needs_adjudication";

/** Compares two answered values by the question's type. Free text never "disagrees": it needs a reader. */
export function compareValues(type: Question["answer_type"], a: unknown, b: unknown): Outcome {
  switch (type) {
    case "decimal":
      try {
        return typeof a === "string" &&
          typeof b === "string" &&
          equals(parseDecimal(a), parseDecimal(b))
          ? "agree"
          : "disagree";
      } catch {
        return "disagree";
      }
    case "list": {
      if (!Array.isArray(a) || !Array.isArray(b)) return "disagree";
      const set = (xs: unknown[]) => new Set(xs.map((x) => normalizeWhitespace(String(x))));
      const [sa, sb] = [set(a), set(b)];
      return sa.size === sb.size && [...sa].every((x) => sb.has(x)) ? "agree" : "disagree";
    }
    case "text":
      return typeof a === "string" &&
        typeof b === "string" &&
        normalizeWhitespace(a) === normalizeWhitespace(b)
        ? "agree"
        : "needs_adjudication";
    default:
      return a === b ? "agree" : "disagree";
  }
}

export interface CompareResult {
  question: string;
  outcome: Outcome;
  /** extract-v2: the fields whose values differ (empty when all match). */
  fields_differ?: string[];
  a: { status: string; value?: unknown; fields?: Record<string, unknown> };
  b: { status: string; value?: unknown; fields?: Record<string, unknown> };
}

export interface CompareFile {
  jurisdiction: string;
  run_a: string;
  run_b: string;
  compared_at: string;
  /** "fields" when both runs are extract-v2 or later; "value" otherwise. */
  basis: "fields" | "value";
  /** Runs made with a prompt before extract-v2: compare them again after a v2 re-run. */
  requires_v2_rerun: string[];
  summary: Record<Outcome, number>;
  results: CompareResult[];
}

const side = (x: RunAnswer | undefined) =>
  x === undefined
    ? { status: "missing" }
    : {
        status: x.status,
        ...(x.value === undefined ? {} : { value: x.value }),
        ...(x.fields === undefined ? {} : { fields: x.fields }),
      };

/**
 * Per question. Status differs → disagree; both not_found → agree. Both answered:
 * - extract-v2 runs: compared field by field (decimals as fractions, lists as sets); every
 *   field equal → agree even if the free-text value is worded differently, otherwise
 *   disagree with the differing fields named;
 * - older runs: by the value (text → needs_adjudication), and flagged for a v2 re-run.
 */
export function compareRuns(
  a: RunFile,
  b: RunFile,
  questions: readonly Question[],
  now: Date,
): CompareFile {
  if (a.jurisdiction !== b.jurisdiction) throw new Error("runs are for different jurisdictions");
  const requires = [a, b]
    .filter((r) => promptGeneration(r) < FIELDS_REQUIRED_FROM)
    .map((r) => `${r.run_id} (${r.prompt_version})`);
  const basis = requires.length === 0 ? "fields" : "value";
  const find = (r: RunFile, id: string) => r.answers.find((x) => x.question === id);
  const results = questions.map((q): CompareResult => {
    const [x, y] = [find(a, q.id), find(b, q.id)];
    const base = { question: q.id, a: side(x), b: side(y) };
    if (x === undefined || y === undefined || x.status !== y.status)
      return { ...base, outcome: "disagree" };
    if (x.status === "not_found") return { ...base, outcome: "agree" };
    if (basis === "value")
      return { ...base, outcome: compareValues(q.answer_type, x.value, y.value) };
    // Fields that one of the runs was not asked for are not compared.
    const generation = Math.min(promptGeneration(a), promptGeneration(b));
    const differ = q.fields
      .filter((f) => fieldRequiredAt(f, generation))
      .filter((f) => !sameFieldValue(f, x.fields?.[f.key], y.fields?.[f.key]))
      .map((f) => f.key);
    return { ...base, outcome: differ.length === 0 ? "agree" : "disagree", fields_differ: differ };
  });
  const summary = { agree: 0, disagree: 0, needs_adjudication: 0 };
  for (const r of results) summary[r.outcome]++;
  return {
    jurisdiction: a.jurisdiction,
    run_a: a.run_id,
    run_b: b.run_id,
    compared_at: now.toISOString(),
    basis,
    requires_v2_rerun: requires,
    summary,
    results,
  };
}

export function writeCompare(dirs: KnowledgeDirs, c: CompareFile): string {
  const dir = join(dirs.runsDir, c.jurisdiction);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `compare-${c.run_a}-${c.run_b}.yaml`);
  writeFileSync(file, toYaml(c));
  return file;
}

export function formatCompare(c: CompareFile): string {
  const show = (v: { status: string; value?: unknown }) =>
    v.status === "answered" ? JSON.stringify(v.value).slice(0, 40) : v.status;
  const lines = [
    ...(c.requires_v2_rerun.length > 0
      ? [
          `⚠ compared by value only: ${c.requires_v2_rerun.join(", ")} predate extract-v2; re-run with the v2 prompt and compare again`,
        ]
      : []),
    `${c.run_a} vs ${c.run_b}: ${String(c.summary.agree)} agree, ${String(c.summary.disagree)} disagree, ${String(c.summary.needs_adjudication)} need adjudication`,
    "question  outcome             run A                                     run B",
  ];
  for (const r of c.results) {
    lines.push(
      `${r.question.padEnd(9)} ${r.outcome.padEnd(19)} ${show(r.a).padEnd(41)} ${show(r.b)}${r.fields_differ !== undefined && r.fields_differ.length > 0 ? `  fields: ${r.fields_differ.join(", ")}` : ""}`,
    );
  }
  return lines.join("\n");
}

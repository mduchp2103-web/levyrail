import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { equals, parseDecimal } from "@levyrail/money";
import type { Question } from "../questions.js";
import { type KnowledgeDirs, normalizeWhitespace, toYaml } from "./dirs.js";
import type { RunAnswer, RunFile } from "./runs.js";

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
  a: { status: string; value?: unknown };
  b: { status: string; value?: unknown };
}

export interface CompareFile {
  jurisdiction: string;
  run_a: string;
  run_b: string;
  compared_at: string;
  summary: Record<Outcome, number>;
  results: CompareResult[];
}

const side = (x: RunAnswer | undefined) =>
  x === undefined
    ? { status: "missing" }
    : { status: x.status, ...(x.value === undefined ? {} : { value: x.value }) };

/** Per question: same status and same value → agree; otherwise disagree (or needs_adjudication for text). */
export function compareRuns(
  a: RunFile,
  b: RunFile,
  questions: readonly Question[],
  now: Date,
): CompareFile {
  if (a.jurisdiction !== b.jurisdiction) throw new Error("runs are for different jurisdictions");
  const find = (r: RunFile, id: string) => r.answers.find((x) => x.question === id);
  const results = questions.map((q): CompareResult => {
    const [x, y] = [find(a, q.id), find(b, q.id)];
    let outcome: Outcome;
    if (x === undefined || y === undefined || x.status !== y.status) outcome = "disagree";
    else if (x.status === "not_found") outcome = "agree";
    else outcome = compareValues(q.answer_type, x.value, y.value);
    return { question: q.id, outcome, a: side(x), b: side(y) };
  });
  const summary = { agree: 0, disagree: 0, needs_adjudication: 0 };
  for (const r of results) summary[r.outcome]++;
  return {
    jurisdiction: a.jurisdiction,
    run_a: a.run_id,
    run_b: b.run_id,
    compared_at: now.toISOString(),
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
    `${c.run_a} vs ${c.run_b}: ${String(c.summary.agree)} agree, ${String(c.summary.disagree)} disagree, ${String(c.summary.needs_adjudication)} need adjudication`,
    "question  outcome             run A                                     run B",
  ];
  for (const r of c.results) {
    lines.push(
      `${r.question.padEnd(9)} ${r.outcome.padEnd(19)} ${show(r.a).padEnd(41)} ${show(r.b)}`,
    );
  }
  return lines.join("\n");
}

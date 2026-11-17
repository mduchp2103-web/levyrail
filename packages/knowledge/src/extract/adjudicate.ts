import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { type Issue, readYaml } from "../issues.js";
import { loadQuestions } from "../questions.js";
import type { CompareFile } from "./compare.js";
import { type KnowledgeDirs, isoDay, toYaml } from "./dirs.js";
import { nextId, readPrompt } from "./pack.js";
import { type RunFile, runAnswerSchema } from "./runs.js";

export const adjudicationSchema = z.strictObject({
  jurisdiction: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*$/),
  adjudication_id: z.string().regex(/^[a-z0-9-]+$/),
  run_a: z.string().min(1),
  run_b: z.string().min(1),
  extractor: z.string().min(1),
  prompt_version: z.string().min(1),
  decisions: z.array(
    z.strictObject({
      question: z.string().regex(/^Q\d{2}$/),
      decision: z.enum(["a", "b", "new", "unresolved"]),
      /** Required for "new": a fresh answer with citations. */
      answer: runAnswerSchema.omit({ question: true }).optional(),
      reason: z.string().min(1),
    }),
  ),
});

export type Adjudication = z.output<typeof adjudicationSchema>;

export function loadAdjudication(file: string): { adjudication?: Adjudication; issues: Issue[] } {
  const { data, issues } = readYaml(file, adjudicationSchema);
  for (const [i, d] of (data?.decisions ?? []).entries()) {
    if (d.decision === "new" && d.answer === undefined) {
      issues.push({
        file,
        field: `decisions.${String(i)}.answer`,
        message: 'decision "new" needs an answer',
      });
    }
  }
  return data === undefined ? { issues } : { adjudication: data, issues };
}

/**
 * Pack for the third, adjudicating run: every question where the two runs disagree or need a
 * reader, with both answers and their citations, plus knowledge/prompts/adjudicate.md.
 */
export function createAdjudicationPack(
  dirs: KnowledgeDirs,
  compare: CompareFile,
  runA: RunFile,
  runB: RunFile,
  now: Date,
): { packId: string; dir: string; items: number } {
  const questions = new Map(loadQuestions(dirs.questionsFile).questions.map((q) => [q.id, q]));
  const answerOf = (r: RunFile, id: string) => r.answers.find((a) => a.question === id);
  const items = compare.results
    .filter((r) => r.outcome !== "agree")
    .map((r) => ({
      question: r.question,
      text: questions.get(r.question)?.text,
      answer_type: questions.get(r.question)?.answer_type,
      outcome: r.outcome,
      run_a: answerOf(runA, r.question) ?? { status: "missing" },
      run_b: answerOf(runB, r.question) ?? { status: "missing" },
    }));
  const prompt = readPrompt(dirs, "adjudicate.md");
  const base = join(dirs.packsDir, compare.jurisdiction);
  const packId = nextId(base, `adj-${compare.run_a}-${compare.run_b}`);
  const dir = join(base, packId);
  mkdirSync(dir, { recursive: true });
  const out = `knowledge/runs/${compare.jurisdiction}/adjudication-${compare.jurisdiction.toLowerCase()}-${isoDay(now)}.yaml`;
  writeFileSync(
    join(dir, "items.yaml"),
    toYaml({ run_a: compare.run_a, run_b: compare.run_b, items }),
  );
  writeFileSync(
    join(dir, "INSTRUCTIONS.md"),
    [
      `# Adjudication pack ${packId}`,
      "",
      `- Jurisdiction: **${compare.jurisdiction}**; runs \`${compare.run_a}\` and \`${compare.run_b}\``,
      `- Items to decide: \`${relative(dirs.root, join(dir, "items.yaml"))}\` (${String(items.length)})`,
      `- Prompt version: \`${prompt.version}\``,
      `- Write the result to: \`${out}\``,
      "",
      "---",
      "",
      prompt.text,
    ].join("\n"),
  );
  return { packId, dir, items: items.length };
}

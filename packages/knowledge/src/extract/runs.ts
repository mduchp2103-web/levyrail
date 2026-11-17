import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Issue, readYaml } from "../issues.js";
import { MAX_QUOTE_LENGTH } from "../profiles.js";
import type { KnowledgeDirs } from "./dirs.js";

export const citationSchema = z.strictObject({
  source: z.string().regex(/^[a-z0-9-]+$/),
  snapshot: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "snapshot must be the sha256 of a pinned text snapshot"),
  location: z.string().min(1),
  quote: z
    .string()
    .min(1)
    .max(MAX_QUOTE_LENGTH, `quote must be at most ${String(MAX_QUOTE_LENGTH)} characters`),
});

export type Citation = z.output<typeof citationSchema>;

export const runAnswerSchema = z.strictObject({
  question: z.string().regex(/^Q\d{2}$/),
  status: z.enum(["answered", "not_found"]),
  value: z.unknown().optional(),
  citations: z.array(citationSchema).default([]),
  /** For not_found: what was searched. */
  searched: z.string().min(1).optional(),
  /** extract-v2: machine-readable fields of the question (value, or null with a reason). */
  fields: z.record(z.string(), z.unknown()).optional(),
  null_reasons: z.record(z.string(), z.string()).optional(),
  notes: z.string().optional(),
});

export type RunAnswer = z.output<typeof runAnswerSchema>;

export const runSchema = z.strictObject({
  jurisdiction: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*$/),
  run_id: z.string().regex(/^[a-z0-9-]+$/),
  extractor: z
    .string()
    .regex(
      /^(claude-code-session|api:[a-z0-9.-]+)$/,
      "extractor must be claude-code-session or api:<model>",
    ),
  prompt_version: z.string().min(1),
  pack_id: z.string().min(1),
  started_at: z.string().min(1),
  finished_at: z.string().min(1).optional(),
  usage: z
    .strictObject({
      input_tokens: z.number().int().nonnegative(),
      output_tokens: z.number().int().nonnegative(),
      estimated_cost_usd: z.string().regex(/^\d+(\.\d+)?$/),
    })
    .optional(),
  answers: z.array(runAnswerSchema),
});

export type RunFile = z.output<typeof runSchema>;

/** 1 for extract-v1, 2 for extract-v2, … (0 when the version is not an extract prompt). */
export const promptGeneration = (run: Pick<RunFile, "prompt_version">): number =>
  Number(/^extract-v(\d+)$/.exec(run.prompt_version)?.[1] ?? 0);

/** From extract-v2 on, every answered question must fill its fields. */
export const FIELDS_REQUIRED_FROM = 2;

export function loadRun(file: string): { run?: RunFile; issues: Issue[] } {
  const { data, issues } = readYaml(file, runSchema);
  return data === undefined ? { issues } : { run: data, issues };
}

/** Accepts a path, or a run id like pl-2026-11-17-a (looked up in knowledge/runs/PL/). */
export function resolveRunFile(dirs: KnowledgeDirs, arg: string): string {
  if (existsSync(arg)) return arg;
  const jur = arg.split("-")[0]?.toUpperCase() ?? "";
  const file = join(dirs.runsDir, jur, arg.endsWith(".yaml") ? arg : `${arg}.yaml`);
  if (!existsSync(file)) throw new Error(`Run file not found: ${arg}`);
  return file;
}

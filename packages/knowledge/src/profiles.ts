import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseDecimal } from "@levyrail/money";
import { z } from "zod";
import type { Catalog } from "./catalog.js";
import { checkFields } from "./fields.js";
import { reviewSchema } from "./rulepack/schema.js";
import { type Issue, readYaml } from "./issues.js";
import { BASE_FIELDS_GENERATION, type Question, applicableQuestions } from "./questions.js";

export const MAX_QUOTE_LENGTH = 300;

export const OPEN_KINDS = ["not_found", "unresolved", "pending"] as const;
/** Open questions an active profile may keep: their RulePack values compile to needs_review. */
export const SETTLED_OPEN_KINDS: ReadonlySet<string> = new Set(["not_found", "unresolved"]);

const citationSchema = z.strictObject({
  source: z.string().min(1),
  snapshot: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "snapshot must be the sha256 (64 hex chars) of the text snapshot"),
  location: z.string().min(1),
  quote: z
    .string()
    .min(1)
    .max(
      MAX_QUOTE_LENGTH,
      `quote must be at most ${String(MAX_QUOTE_LENGTH)} characters (verbatim excerpt)`,
    ),
});

const answerSchema = z.strictObject({
  question: z.string().regex(/^Q\d{2}$/),
  value: z.unknown(),
  citations: z.array(citationSchema).min(1, "every answer needs at least one citation"),
  extracted_by: z.array(z.string().min(1)).default([]),
  /** Machine-readable fields (from extract-v2 runs). */
  fields: z.record(z.string(), z.unknown()).optional(),
  null_reasons: z.record(z.string(), z.string()).optional(),
  /** Set when a third, adjudicating run chose this answer. */
  adjudicated_by: z.string().min(1).optional(),
});

export const profileSchema = z.strictObject({
  jurisdiction: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*$/),
  version: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/, "version must look like 2026-12-01.1"),
  status: z.enum(["draft", "active", "retired"]),
  /**
   * Set by `knowledge:activate --accept-open`: the profile was activated with settled open
   * questions (not found, unresolved), whose RulePack values are needs_review. Never pending ones.
   */
  open_questions_accepted: z.boolean().optional(),
  /**
   * Prompt generation of the runs the answers come from (lowest of the two). Fields introduced
   * by a later prompt (`since`) are not required. Missing = 2 (extract-v2).
   */
  fields_generation: z.int().min(1).optional(),
  /** How the profile was checked; compiled into the RulePack's `meta.review`. */
  review: reviewSchema.optional(),
  answers: z.array(answerSchema),
  /**
   * Questions left without an answer, with the reason. `kind` says whether the question is
   * settled as open (`not_found` by both runs or by the adjudication, `unresolved` by the
   * adjudication) or still `pending` (runs disagree, no adjudication yet). Missing = pending.
   */
  open_questions: z
    .array(
      z.strictObject({
        question: z.string().regex(/^Q\d{2}$/),
        reason: z.string().min(1),
        kind: z.enum(OPEN_KINDS).optional(),
      }),
    )
    .default([]),
});

export type Profile = z.output<typeof profileSchema>;

/** Checks an answer value against the question's answer_type (decimals must be strings). */
export function valueProblem(q: Question, value: unknown): string | undefined {
  switch (q.answer_type) {
    case "decimal":
      if (typeof value !== "string") return 'decimal answers must be quoted strings, e.g. "0.23"';
      try {
        parseDecimal(value);
        return undefined;
      } catch {
        return `"${value}" is not a valid decimal`;
      }
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be true or false";
    case "date":
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
        ? undefined
        : "must be a date like 2027-01-01";
    case "list":
      return Array.isArray(value) && value.every((v) => typeof v === "string")
        ? undefined
        : "must be a list of strings";
    case "enum":
      if (typeof value !== "string" || value.length === 0) return "must be a non-empty string";
      return q.allowed_values === undefined || q.allowed_values.includes(value)
        ? undefined
        : `must be one of ${q.allowed_values.join(", ")}`;
    default:
      return typeof value === "string" && value.length > 0
        ? undefined
        : "must be a non-empty string";
  }
}

export function validateProfile(
  file: string,
  catalog: Catalog,
  questions: readonly Question[],
): { profile?: Profile; issues: Issue[] } {
  const { data: p, issues } = readYaml(file, profileSchema);
  if (p === undefined) return { issues };
  return { profile: p, issues: [...issues, ...checkProfile(file, p, catalog, questions)] };
}

/** Rules for an already-parsed profile (used by validate and by activation). */
export function checkProfile(
  file: string,
  p: Profile,
  catalog: Catalog,
  questions: readonly Question[],
): Issue[] {
  const issues: Issue[] = [];
  const folder = basename(join(file, ".."));
  if (p.jurisdiction !== folder) {
    issues.push({
      file,
      field: "jurisdiction",
      message: `"${p.jurisdiction}" must match its folder "${folder}"`,
    });
  }
  if (basename(file, ".yaml") !== p.version) {
    issues.push({ file, field: "version", message: `"${p.version}" must match the file name` });
  }
  const byId = new Map(questions.map((q) => [q.id, q]));
  const answered = new Set<string>();
  const active = p.status === "active";

  p.answers.forEach((a, i) => {
    const at = `answers.${String(i)}`;
    const q = byId.get(a.question);
    if (q === undefined) {
      issues.push({ file, field: `${at}.question`, message: `unknown question ${a.question}` });
    } else if (a.fields !== undefined) {
      // extract-v2 answers: `value` is the plain-text answer; typed data live in `fields`.
      if (typeof a.value !== "string" || a.value.trim() === "")
        issues.push({ file, field: `${at}.value`, message: "value must be a plain-text answer" });
      for (const i of checkFields(
        q.fields,
        a.fields,
        a.null_reasons,
        p.fields_generation ?? BASE_FIELDS_GENERATION,
      ))
        issues.push({ file, field: `${at}.fields.${i.key}`, message: i.message });
    } else {
      const problem = valueProblem(q, a.value);
      if (problem !== undefined) issues.push({ file, field: `${at}.value`, message: problem });
    }
    if (answered.has(a.question)) {
      issues.push({ file, field: `${at}.question`, message: `${a.question} is answered twice` });
    }
    answered.add(a.question);

    const tiers: number[] = [];
    a.citations.forEach((c, j) => {
      const source = catalog.sources.get(c.source);
      if (source === undefined) {
        issues.push({
          file,
          field: `${at}.citations.${String(j)}.source`,
          message: `unknown source "${c.source}" (not in knowledge/sources)`,
        });
      } else {
        tiers.push(source.tier);
      }
    });
    if (active && tiers.length > 0 && tiers.every((t) => t === 4)) {
      issues.push({
        file,
        field: `${at}.citations`,
        message: "an active profile cannot rest on tier 4 (secondary) sources only",
      });
    }
    if (active && new Set(a.extracted_by).size < 2) {
      issues.push({
        file,
        field: `${at}.extracted_by`,
        message: "an active profile needs two independent matching extractions",
      });
    }
  });

  if (active) {
    const taxType = catalog.taxTypes.get(p.jurisdiction);
    if (taxType === undefined) {
      issues.push({
        file,
        field: "jurisdiction",
        message: `no knowledge/sources/${p.jurisdiction}.yaml, so its tax type is unknown`,
      });
    } else {
      // Settled open questions (not found, unresolved) are allowed only when accepted at
      // activation: they compile to needs_review.
      const settled = new Set(
        p.open_questions_accepted === true
          ? p.open_questions
              .filter((o) => o.kind !== undefined && SETTLED_OPEN_KINDS.has(o.kind))
              .map((o) => o.question)
          : [],
      );
      const missing = applicableQuestions(questions, taxType).filter(
        (q) => !answered.has(q.id) && !settled.has(q.id),
      );
      if (missing.length > 0) {
        issues.push({
          file,
          field: "answers",
          message: `active profile is missing ${missing.map((q) => q.id).join(", ")}`,
        });
      }
    }
  }
  return issues;
}

/** knowledge/profiles/<JUR>/<version>.yaml */
export function profileFiles(profilesDir: string): string[] {
  if (!existsSync(profilesDir)) return [];
  return readdirSync(profilesDir)
    .sort()
    .map((d) => join(profilesDir, d))
    .filter((d) => statSync(d).isDirectory())
    .flatMap((d) =>
      readdirSync(d)
        .filter((f) => f.endsWith(".yaml"))
        .sort()
        .map((f) => join(d, f)),
    );
}

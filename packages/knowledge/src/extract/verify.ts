import { type Catalog, loadCatalog } from "../catalog.js";
import { checkFields } from "../fields.js";
import { valueProblem } from "../profiles.js";
import { type Question, applicableQuestions, loadQuestions } from "../questions.js";
import { loadAdjudication } from "./adjudicate.js";
import { type KnowledgeDirs, normalizeWhitespace } from "./dirs.js";
import { readPinned } from "./pin.js";
import {
  type Citation,
  FIELDS_REQUIRED_FROM,
  type RunAnswer,
  type RunFile,
  loadRun,
  promptGeneration,
} from "./runs.js";

export interface Finding {
  level: "error" | "warning";
  code: string;
  question?: string;
  message: string;
}

/** Normalised pinned texts, loaded once per (source, sha). */
export class PinnedTexts {
  private readonly cache = new Map<string, string | undefined>();
  constructor(private readonly dirs: KnowledgeDirs) {}
  get(source: string, sha: string): string | undefined {
    const key = `${source}@${sha}`;
    if (!this.cache.has(key)) {
      const raw = readPinned(this.dirs, source, sha);
      this.cache.set(key, raw === undefined ? undefined : normalizeWhitespace(raw));
    }
    return this.cache.get(key);
  }
}

/**
 * A citation holds when its snapshot is pinned for that very source and the quote occurs in
 * it verbatim. Only whitespace is normalised: case, punctuation and diacritics must match.
 */
export function checkCitation(
  c: Citation,
  catalog: Catalog,
  texts: PinnedTexts,
  question?: string,
): Finding[] {
  const at = (code: string, message: string): Finding => ({
    level: "error",
    code,
    ...(question === undefined ? {} : { question }),
    message,
  });
  if (!catalog.sources.has(c.source))
    return [at("unknown_source", `source "${c.source}" is not in the catalog`)];
  const text = texts.get(c.source, c.snapshot);
  if (text === undefined) {
    return [
      at(
        "snapshot_not_pinned",
        `snapshot ${c.snapshot.slice(0, 12)}… is not a pinned snapshot of ${c.source}`,
      ),
    ];
  }
  if (!text.includes(normalizeWhitespace(c.quote))) {
    return [
      at(
        "quote_not_found",
        `quote not found verbatim in ${c.source}@${c.snapshot.slice(0, 12)}… (${c.location}): "${c.quote.slice(0, 80)}"`,
      ),
    ];
  }
  return [];
}

/** Checks one answer: value type, citations, weak basis. */
export function checkAnswer(
  a: RunAnswer,
  q: Question | undefined,
  catalog: Catalog,
  texts: PinnedTexts,
  requireFields = false,
  /** Prompt generation of the answer: fields introduced later may be left out. */
  generation = Number.POSITIVE_INFINITY,
): Finding[] {
  const out: Finding[] = [];
  const err = (code: string, message: string) =>
    out.push({ level: "error", code, question: a.question, message });
  if (q === undefined) {
    err("unknown_question", `${a.question} does not apply to this jurisdiction`);
    return out;
  }
  if (a.status === "answered") {
    if (a.value === undefined) err("missing_value", "answered without a value");
    else if (requireFields) {
      // extract-v2: `value` is the human-readable answer; typed data live in `fields`.
      if (typeof a.value !== "string" || a.value.trim() === "") {
        err("bad_value", "value must be a plain-text answer");
      }
    } else {
      const problem = valueProblem(q, a.value);
      if (problem !== undefined)
        err("bad_value", `value ${problem} (answer_type ${q.answer_type})`);
    }
    if (a.citations.length === 0) err("no_citation", "an answer needs at least one citation");
    if (requireFields || a.fields !== undefined) {
      for (const i of checkFields(q.fields, a.fields, a.null_reasons, generation))
        err("bad_field", `fields.${i.key}: ${i.message}`);
    }
    const tiers = a.citations
      .map((c) => catalog.sources.get(c.source)?.tier)
      .filter((t) => t !== undefined);
    if (tiers.length > 0 && tiers.every((t) => t >= 3)) {
      out.push({
        level: "warning",
        code: "weak_basis",
        question: a.question,
        message: "only tier 3-4 citations",
      });
    }
  } else {
    if (a.value !== undefined) err("value_on_not_found", "not_found must not carry a value");
    if (a.searched === undefined) err("missing_searched", "not_found must say what was searched");
  }
  for (const c of a.citations) out.push(...checkCitation(c, catalog, texts, a.question));
  return out;
}

export interface RunVerification {
  run?: RunFile;
  findings: Finding[];
}

/** `pnpm knowledge:verify-run <file>` */
export function verifyRun(dirs: KnowledgeDirs, file: string): RunVerification {
  const { run, issues } = loadRun(file);
  if (run === undefined) {
    return {
      findings: issues.map((i) => ({
        level: "error",
        code: "schema",
        message: `${i.field}: ${i.message}`,
      })),
    };
  }
  const { catalog } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
  const taxType = catalog.taxTypes.get(run.jurisdiction);
  const findings: Finding[] = [];
  if (taxType === undefined) {
    return {
      run,
      findings: [
        {
          level: "error",
          code: "unknown_jurisdiction",
          message: `no sources for ${run.jurisdiction}`,
        },
      ],
    };
  }
  const questions = applicableQuestions(loadQuestions(dirs.questionsFile).questions, taxType);
  const byId = new Map(questions.map((q) => [q.id, q]));
  const texts = new PinnedTexts(dirs);
  const seen = new Set<string>();
  for (const a of run.answers) {
    if (seen.has(a.question))
      findings.push({
        level: "error",
        code: "duplicate",
        question: a.question,
        message: "answered twice",
      });
    seen.add(a.question);
    findings.push(
      ...checkAnswer(
        a,
        byId.get(a.question),
        catalog,
        texts,
        promptGeneration(run) >= FIELDS_REQUIRED_FROM,
        promptGeneration(run),
      ),
    );
  }
  for (const q of questions) {
    if (!seen.has(q.id)) {
      findings.push({
        level: "error",
        code: "missing_question",
        question: q.id,
        message: "neither answered nor not_found",
      });
    }
  }
  return { run, findings };
}

export function formatFindings(file: string, v: RunVerification): string {
  const errors = v.findings.filter((f) => f.level === "error");
  const warnings = v.findings.filter((f) => f.level === "warning");
  const answered = v.run?.answers.filter((a) => a.status === "answered").length ?? 0;
  const notFound = v.run?.answers.filter((a) => a.status === "not_found").length ?? 0;
  const lines = [
    `${errors.length === 0 ? "✓" : "✗"} ${file}: ${String(answered)} answered, ${String(notFound)} not_found, ${String(errors.length)} error(s), ${String(warnings.length)} warning(s)`,
  ];
  for (const f of v.findings)
    lines.push(`  ${f.level === "error" ? "✗" : "⚠"} ${f.question ?? "-"} ${f.code}: ${f.message}`);
  return lines.join("\n");
}

/**
 * `pnpm knowledge:verify-run <adjudication file>`: an adjudication is checked like a run, but only
 * for what it adds. Every decided question must be applicable, and every `new` answer must pass
 * the same checks as an extract-v2 answer (fields filled, citations verbatim in a pinned snapshot).
 */
export function verifyAdjudication(dirs: KnowledgeDirs, file: string): { findings: Finding[] } {
  const { adjudication, issues } = loadAdjudication(file);
  const findings: Finding[] = issues.map((i) => ({
    level: "error",
    code: "schema",
    message: `${i.field}: ${i.message}`,
  }));
  if (adjudication === undefined) return { findings };
  const { catalog } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
  const taxType = catalog.taxTypes.get(adjudication.jurisdiction);
  if (taxType === undefined) {
    findings.push({
      level: "error",
      code: "unknown_jurisdiction",
      message: `no sources for ${adjudication.jurisdiction}`,
    });
    return { findings };
  }
  const questions = applicableQuestions(loadQuestions(dirs.questionsFile).questions, taxType);
  const byId = new Map(questions.map((q) => [q.id, q]));
  const texts = new PinnedTexts(dirs);
  const seen = new Set<string>();
  for (const d of adjudication.decisions) {
    if (seen.has(d.question))
      findings.push({
        level: "error",
        code: "duplicate",
        question: d.question,
        message: "decided twice",
      });
    seen.add(d.question);
    if (!byId.has(d.question)) {
      findings.push({
        level: "error",
        code: "unknown_question",
        question: d.question,
        message: "not an applicable question",
      });
      continue;
    }
    if (d.decision === "new" && d.answer !== undefined) {
      findings.push(
        ...checkAnswer(
          { ...d.answer, question: d.question },
          byId.get(d.question),
          catalog,
          texts,
          true,
        ),
      );
    }
  }
  return { findings };
}

/** adjudicate-vN decides between extract-vN runs: its new answers fill the same fields. */
export const adjudicationGeneration = (promptVersion: string): number =>
  Number(/^adjudicate-v(\d+)$/.exec(promptVersion)?.[1] ?? Number.POSITIVE_INFINITY);

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { loadCatalog } from "../catalog.js";
import type { Issue } from "../issues.js";
import { type Profile, checkProfile, profileSchema } from "../profiles.js";
import { BASE_FIELDS_GENERATION, applicableQuestions, loadQuestions } from "../questions.js";
import type { Adjudication } from "./adjudicate.js";
import { compareRuns } from "./compare.js";
import { type KnowledgeDirs, isoDay, toYaml } from "./dirs.js";
import { type RunAnswer, type RunFile, promptGeneration } from "./runs.js";
import { type Finding, PinnedTexts, checkCitation } from "./verify.js";

type ProfileAnswer = Profile["answers"][number];

const dedupe = (cs: RunAnswer["citations"]) => {
  const seen = new Set<string>();
  return cs.filter((c) => {
    const k = `${c.source}|${c.snapshot}|${c.quote}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

function nextVersion(dir: string, now: Date): string {
  const used = existsSync(dir) ? readdirSync(dir) : [];
  let n = 1;
  while (used.includes(`${isoDay(now)}.${String(n)}.yaml`)) n++;
  return `${isoDay(now)}.${String(n)}`;
}

/**
 * Builds a draft profile from two independent runs (and optionally an adjudication):
 * agree → answer with extracted_by [a, b]; adjudicated → that answer plus adjudicated_by;
 * unresolved, not found by both, or still disagreeing → open_questions with the reason.
 * Every kept citation must check against its pinned snapshot.
 */
export function buildProfile(
  dirs: KnowledgeDirs,
  runA: RunFile,
  runB: RunFile,
  adjudication: Adjudication | undefined,
  now: Date,
): { file: string; profile: Profile } {
  const jur = runA.jurisdiction;
  const { catalog } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
  const taxType = catalog.taxTypes.get(jur);
  if (taxType === undefined) throw new Error(`No knowledge/sources/${jur}.yaml`);
  if (
    adjudication !== undefined &&
    (adjudication.run_a !== runA.run_id || adjudication.run_b !== runB.run_id)
  ) {
    throw new Error("the adjudication was made for other runs");
  }
  const questions = applicableQuestions(loadQuestions(dirs.questionsFile).questions, taxType);
  const compare = compareRuns(runA, runB, questions, now);
  const get = (r: RunFile, id: string) => r.answers.find((a) => a.question === id);
  const answers: ProfileAnswer[] = [];
  const open: Profile["open_questions"] = [];
  const extractedBy = [runA.run_id, runB.run_id];

  const take = (q: string, a: Omit<RunAnswer, "question">, extra: Partial<ProfileAnswer> = {}) => {
    if (a.status === "not_found") {
      open.push({
        question: q,
        reason: `not found in the pinned sources${a.searched ? `: ${a.searched}` : ""}`,
        kind: "not_found",
      });
      return;
    }
    answers.push({
      question: q,
      value: a.value,
      citations: dedupe(a.citations),
      ...(a.fields === undefined ? {} : { fields: a.fields }),
      ...(a.null_reasons === undefined ? {} : { null_reasons: a.null_reasons }),
      extracted_by: [...extractedBy],
      ...extra,
    });
  };

  for (const r of compare.results) {
    const [a, b] = [get(runA, r.question), get(runB, r.question)];
    if (r.outcome === "agree" && a !== undefined && b !== undefined) {
      if (a.status === "not_found") {
        open.push({
          question: r.question,
          reason: "not found in the pinned sources by both runs",
          kind: "not_found",
        });
      } else {
        take(r.question, { ...a, citations: [...a.citations, ...b.citations] });
      }
      continue;
    }
    const d = adjudication?.decisions.find((x) => x.question === r.question);
    if (d === undefined) {
      open.push({
        question: r.question,
        reason: `runs ${r.outcome === "disagree" ? "disagree" : "need adjudication"}; no adjudication yet`,
        kind: "pending",
      });
    } else if (d.decision === "unresolved") {
      open.push({
        question: r.question,
        reason: `unresolved by adjudication: ${d.reason}`,
        kind: "unresolved",
      });
    } else {
      const chosen = d.decision === "a" ? a : d.decision === "b" ? b : d.answer;
      if (chosen === undefined)
        open.push({
          question: r.question,
          reason: `adjudication chose "${d.decision}" but that answer is missing`,
          kind: "pending",
        });
      else take(r.question, chosen, { adjudicated_by: adjudication?.adjudication_id ?? "" });
    }
  }

  // Never write a citation that does not check.
  const texts = new PinnedTexts(dirs);
  const bad: Finding[] = answers.flatMap((a) =>
    a.citations.flatMap((c) => checkCitation(c, catalog, texts, a.question)),
  );
  if (bad.length > 0)
    throw new Error(
      `citations do not check:\n${bad.map((f) => `  ${f.question ?? ""} ${f.message}`).join("\n")}`,
    );

  const dir = join(dirs.profilesDir, jur);
  mkdirSync(dir, { recursive: true });
  const version = nextVersion(dir, now);
  const profile: Profile = {
    jurisdiction: jur,
    version,
    status: "draft",
    ...(Math.min(promptGeneration(runA), promptGeneration(runB)) > BASE_FIELDS_GENERATION
      ? { fields_generation: Math.min(promptGeneration(runA), promptGeneration(runB)) }
      : {}),
    answers,
    open_questions: open,
  };
  const file = join(dir, `${version}.yaml`);
  // No YAML anchors/aliases: reviewers read these files as plain text.
  writeFileSync(file, toYaml(profile), { flag: "wx" });
  return { file, profile };
}

/**
 * `pnpm knowledge:activate <profile>`: applies the active-profile rules (every applicable question
 * answered, two independent extractions, no tier-4-only basis) and re-checks every citation
 * against its pinned snapshot. Only then is the status switched to active.
 */
export function activateProfile(
  dirs: KnowledgeDirs,
  file: string,
  opts: { acceptOpen?: boolean } = {},
): { ok: boolean; issues: Issue[] } {
  const raw = readFileSync(file, "utf8");
  const parsed = profileSchema.safeParse(parse(raw));
  if (!parsed.success)
    return { ok: false, issues: [{ file, field: "(root)", message: parsed.error.message }] };
  const p = parsed.data;
  if (p.status !== "draft")
    return {
      ok: false,
      issues: [
        { file, field: "status", message: `only a draft can be activated (is ${p.status})` },
      ],
    };
  const { catalog } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
  const questions = loadQuestions(dirs.questionsFile).questions;
  const acceptOpen = opts.acceptOpen === true && p.open_questions.length > 0;
  const asActive: Profile = {
    ...p,
    status: "active",
    ...(acceptOpen ? { open_questions_accepted: true } : {}),
  };
  const issues = checkProfile(file, asActive, catalog, questions);
  const texts = new PinnedTexts(dirs);
  for (const a of p.answers) {
    for (const c of a.citations) {
      for (const f of checkCitation(c, catalog, texts, a.question)) {
        issues.push({ file, field: `answers.${a.question}`, message: f.message });
      }
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  writeFileSync(
    file,
    raw.replace(
      /^status: draft$/m,
      acceptOpen ? "status: active\nopen_questions_accepted: true" : "status: active",
    ),
  );
  return { ok: true, issues: [] };
}

export const profileVersionOf = (file: string): string => basename(file, ".yaml");

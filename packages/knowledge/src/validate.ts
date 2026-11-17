import { join } from "node:path";
import { loadCatalog } from "./catalog.js";
import { type Issue, formatIssues } from "./issues.js";
import { profileFiles, validateProfile } from "./profiles.js";
import { loadQuestions } from "./questions.js";

export interface KnowledgePaths {
  sourcesDir: string;
  domainsFile: string;
  questionsFile: string;
  profilesDir: string;
}

export const knowledgePaths = (root: string): KnowledgePaths => ({
  sourcesDir: join(root, "sources"),
  domainsFile: join(root, "official-domains.yaml"),
  questionsFile: join(root, "questions.yaml"),
  profilesDir: join(root, "profiles"),
});

export interface ValidationResult {
  issues: Issue[];
  sources: number;
  jurisdictions: number;
  questions: number;
  profiles: number;
}

/** `pnpm knowledge:validate`: source catalog, official domains, questions and profiles. */
export function validateKnowledge(paths: KnowledgePaths): ValidationResult {
  const { catalog, issues } = loadCatalog(paths.sourcesDir, paths.domainsFile);
  const q = loadQuestions(paths.questionsFile);
  issues.push(...q.issues);
  const files = profileFiles(paths.profilesDir);
  for (const file of files) issues.push(...validateProfile(file, catalog, q.questions).issues);
  return {
    issues,
    sources: catalog.sources.size,
    jurisdictions: catalog.taxTypes.size,
    questions: q.questions.length,
    profiles: files.length,
  };
}

export function formatValidation(r: ValidationResult): string {
  const summary = `${String(r.sources)} sources in ${String(r.jurisdictions)} jurisdictions, ${String(r.questions)} questions, ${String(r.profiles)} profiles`;
  return r.issues.length === 0
    ? `✓ knowledge valid: ${summary}`
    : `✗ ${String(r.issues.length)} problem(s) (${summary}):\n${formatIssues(r.issues)}`;
}

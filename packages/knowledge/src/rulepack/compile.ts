import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { sha256 } from "../fetch/store.js";
import type { KnowledgeDirs } from "../extract/dirs.js";
import { type Profile, profileSchema } from "../profiles.js";
import { loadQuestions } from "../questions.js";
import {
  COMPILER_VERSION,
  MAPPING,
  type RulePack,
  type RulePackFile,
  RULEPACK_SCHEMA_VERSION,
  type RuleValue,
  rulePackSchema,
} from "./schema.js";

/** JSON with object keys sorted at every level: the same data always gives the same bytes. */
export function canonicalJson(value: unknown, indent = 0): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value), null, indent);
}

const isOther = (v: unknown): boolean => v === "other" || (Array.isArray(v) && v.includes("other"));

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let node = target;
  for (const p of parts.slice(0, -1)) {
    node[p] ??= {};
    node = node[p] as Record<string, unknown>;
  }
  node[parts[parts.length - 1] ?? ""] = value;
}

/** One RulePack value from the profile: ok with citations, or needs_review with the reason. */
function compileValue(p: Profile, question: string, key: string): RuleValue {
  const rule_id = `${p.jurisdiction}-${question}-${key}`;
  const answer = p.answers.find((a) => a.question === question);
  const review = (reason: string, citations: RuleValue["citations"] = []): RuleValue => ({
    status: "needs_review",
    value: null,
    rule_id,
    question,
    citations,
    reason,
  });
  if (answer === undefined) {
    const open = p.open_questions.find((o) => o.question === question);
    return review(
      open === undefined ? "question not answered in the profile" : `open question: ${open.reason}`,
    );
  }
  const citations = answer.citations.map((c) => ({
    source: c.source,
    snapshot: c.snapshot,
    location: c.location,
  }));
  if (answer.fields === undefined)
    return review("no structured fields (answer predates extract-v2)", citations);
  if (!(key in answer.fields)) return review(`field ${key} missing from the answer`, citations);
  const value = answer.fields[key];
  if (value === null || value === undefined) {
    return review(`null: ${answer.null_reasons?.[key] ?? "no reason given"}`, citations);
  }
  if (isOther(value)) return review(`"other": the law does not fit the listed choices`, citations);
  if (citations.length === 0) return review("answer has no citation", citations);
  return { status: "ok", value, rule_id, question, citations };
}

export interface CompileOptions {
  /** Defaults to the date part of the profile version (e.g. 2026-11-17.1 → 2026-11-17). */
  validFrom?: string;
  validTo?: string | null;
}

/**
 * Deterministic compiler: profile → RulePack. No clock, no randomness, no defaults:
 * `other`, `null` and unanswered questions become needs_review.
 */
export function compileProfile(
  dirs: KnowledgeDirs,
  profileFile: string,
  opts: CompileOptions = {},
): RulePackFile {
  const raw = readFileSync(profileFile, "utf8");
  const p = profileSchema.parse(parse(raw));
  if (p.status === "retired") throw new Error("a retired profile is not compiled");
  // Every mapped (question, field) must exist in questions.yaml.
  const questions = new Map(loadQuestions(dirs.questionsFile).questions.map((q) => [q.id, q]));
  for (const [path, q, key] of MAPPING) {
    if (!questions.get(q)?.fields.some((f) => f.key === key))
      throw new Error(`mapping ${path}: ${q} has no field ${key}`);
  }
  const body: Record<string, unknown> = {
    meta: {
      jurisdiction: p.jurisdiction,
      version: p.version,
      status: p.status,
      valid_from: opts.validFrom ?? p.version.slice(0, 10),
      valid_to: opts.validTo ?? null,
      source_profile_version: p.version,
      profile_hash: sha256(raw),
      compiler_version: COMPILER_VERSION,
      schema_version: RULEPACK_SCHEMA_VERSION,
      ...(p.review === undefined ? {} : { review: p.review }),
    },
  };
  const review: string[] = [];
  for (const [path, q, key] of MAPPING) {
    const v = compileValue(p, q, key);
    if (v.status === "needs_review") review.push(path);
    setPath(body, path, v);
  }
  body.needs_review = review.sort();
  const pack: RulePack = rulePackSchema.parse(body);
  return { ...pack, content_hash: sha256(canonicalJson(pack)) };
}

/**
 * Writes knowledge/rulepacks/<JUR>/<version>.json. The same content is a no-op; different
 * content for an existing version is refused (never overwritten).
 */
export function writeRulePack(
  dirs: KnowledgeDirs,
  pack: RulePackFile,
): { file: string; created: boolean } {
  const dir = join(dirs.root, "rulepacks", pack.meta.jurisdiction);
  const file = join(dir, `${pack.meta.version}.json`);
  const text = `${canonicalJson(pack, 2)}\n`;
  if (existsSync(file)) {
    if (readFileSync(file, "utf8") === text) return { file, created: false };
    throw new Error(
      `${file} already exists with different content: compile into a new profile version`,
    );
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text, { flag: "wx" });
  return { file, created: true };
}

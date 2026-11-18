import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { type Db, rulePacks } from "@levyrail/db";
import { sha256 } from "../fetch/store.js";
import { canonicalJson } from "./compile.js";
import { type RulePackFile, rulePackFileSchema } from "./schema.js";

export function readRulePackFile(file: string): RulePackFile {
  const pack = rulePackFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const { content_hash, ...body } = pack;
  if (sha256(canonicalJson(body)) !== content_hash)
    throw new Error(`${file}: content_hash does not match the content`);
  return pack;
}

export type LoadOutcome = "inserted" | "already_loaded";

/**
 * Inserts a RulePack into rule_packs (status from the profile: draft or active). An existing
 * (jurisdiction, version) is never overwritten: same hash → already_loaded, else an error.
 */
export async function loadRulePack(db: Db, pack: RulePackFile): Promise<LoadOutcome> {
  const { meta } = pack;
  const existing = await db
    .select({ contentHash: rulePacks.contentHash })
    .from(rulePacks)
    .where(
      and(eq(rulePacks.jurisdictionCode, meta.jurisdiction), eq(rulePacks.version, meta.version)),
    );
  const first = existing[0];
  if (first !== undefined) {
    if (first.contentHash === pack.content_hash) return "already_loaded";
    throw new Error(
      `rule pack ${meta.jurisdiction} ${meta.version} already exists with different content; not overwritten`,
    );
  }
  await db.insert(rulePacks).values({
    jurisdictionCode: meta.jurisdiction,
    version: meta.version,
    status: meta.status,
    validFrom: new Date(`${meta.valid_from}T00:00:00Z`),
    validTo: meta.valid_to === null ? null : new Date(`${meta.valid_to}T00:00:00Z`),
    content: pack,
    contentHash: pack.content_hash,
  });
  return "inserted";
}

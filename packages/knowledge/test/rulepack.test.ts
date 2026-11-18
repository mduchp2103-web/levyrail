import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { MIGRATIONS_FOLDER, rulePacks } from "@levyrail/db";
import * as dbSchema from "@levyrail/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type KnowledgeDirs,
  MAPPING,
  type RuleValue,
  canonicalJson,
  compileProfile,
  knowledgeDirs,
  loadRulePack,
  readRulePackFile,
  writeRulePack,
} from "../src/index.js";

// Format test data only: fictional jurisdiction XX. NOT LAW.
const REPO = fileURLToPath(new URL("../../../knowledge", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/rulepack/XX/2026-11-17.1.yaml", import.meta.url));
let dirs: KnowledgeDirs;
let profileFile: string;

beforeEach(() => {
  dirs = knowledgeDirs(mkdtempSync(join(tmpdir(), "krp-")));
  cpSync(join(REPO, "questions.yaml"), dirs.questionsFile);
  profileFile = join(dirs.profilesDir, "XX", "2026-11-17.1.yaml");
  mkdirSync(join(dirs.profilesDir, "XX"), { recursive: true });
  cpSync(FIXTURE, profileFile);
});

const at = (pack: Record<string, unknown>, path: string): RuleValue =>
  path.split(".").reduce<unknown>((n, k) => (n as Record<string, unknown>)[k], pack) as RuleValue;

describe("compile", () => {
  it("compiles the fixture profile into the expected RulePack", () => {
    const pack = compileProfile(dirs, profileFile);
    expect(pack.meta).toMatchObject({
      jurisdiction: "XX",
      version: "2026-11-17.1",
      status: "draft",
      valid_from: "2026-11-17",
      valid_to: null,
      source_profile_version: "2026-11-17.1",
      compiler_version: "rulepack-compiler-v1",
    });
    expect(pack.tax.standard_rate).toEqual({
      status: "ok",
      value: "0.23",
      rule_id: "XX-Q02-standard_rate",
      question: "Q02",
      citations: [{ source: "xx-act", snapshot: "a".repeat(64), location: "Art. 41 ust. 1" }],
    });
    expect(pack.place_of_supply.b2b).toMatchObject({ status: "ok", value: "customer_location" });
    expect(pack.rounding.invoice.mode).toMatchObject({
      status: "ok",
      value: "half_up",
      rule_id: "XX-Q29-rounding_mode",
    });
    expect(pack.rounding.invoice.scale).toMatchObject({ status: "ok", value: 2 });
    expect(pack.evidence.min_items).toMatchObject({ status: "ok", value: 2 });
  });

  it("turns null, other and open questions into needs_review, never a default", () => {
    const pack = compileProfile(dirs, profileFile);
    expect(pack.rounding.invoice.scope).toMatchObject({
      status: "needs_review",
      value: null,
      reason: "null: Not stated whether per line or per invoice total.",
    });
    const reasonOf = (v: RuleValue) => (v.status === "needs_review" ? v.reason : "");
    expect(pack.b2b.on_validation_unavailable.status).toBe("needs_review");
    expect(reasonOf(pack.b2b.on_validation_unavailable)).toContain('"other"');
    expect(pack.evidence.accepted).toMatchObject({ status: "needs_review", value: null }); // list contains other
    expect(reasonOf(pack.crypto.consideration_treatment)).toContain("open question");
    expect(reasonOf(pack.b2b.reverse_charge)).toContain("predates extract-v2");
    expect(pack.tax.tax_type).toMatchObject({
      status: "needs_review",
      reason: "question not answered in the profile",
    });
    expect(pack.needs_review).toContain("rounding.invoice.scope");
    expect(pack.needs_review).not.toContain("tax.standard_rate");
  });

  it("gives every value a rule_id and question, and every ok value a citation", () => {
    const pack = compileProfile(dirs, profileFile) as unknown as Record<string, unknown>;
    for (const [path, q, key] of MAPPING) {
      const v = at(pack, path);
      expect(v.rule_id, path).toBe(`XX-${q}-${key}`);
      expect(v.question, path).toBe(q);
      if (v.status === "ok") expect(v.citations.length, path).toBeGreaterThan(0);
    }
  });

  it("is deterministic: same profile, same file, same content_hash", () => {
    const a = compileProfile(dirs, profileFile);
    const b = compileProfile(dirs, profileFile);
    expect(b.content_hash).toBe(a.content_hash);
    expect(canonicalJson(b)).toBe(canonicalJson(a));
    const first = writeRulePack(dirs, a);
    expect(first.created).toBe(true);
    const bytes = readFileSync(first.file, "utf8");
    expect(writeRulePack(dirs, b)).toEqual({ file: first.file, created: false });
    expect(readFileSync(first.file, "utf8")).toBe(bytes);
    expect(readRulePackFile(first.file).content_hash).toBe(a.content_hash);
  });

  it("never overwrites a rule pack file with different content", () => {
    writeRulePack(dirs, compileProfile(dirs, profileFile));
    writeFileSync(
      profileFile,
      readFileSync(profileFile, "utf8").replace('standard_rate: "0.23"', 'standard_rate: "0.24"'),
    );
    expect(() => writeRulePack(dirs, compileProfile(dirs, profileFile))).toThrow(
      /already exists with different content/,
    );
  });
});

describe("load-rulepack", () => {
  it("inserts once with the profile status and never overwrites the same version", async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: dbSchema });
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    await client.query(
      "insert into jurisdictions (code, level, tax_type, currency, name, is_eu) values ('XX', 'country', 'vat', 'EUR', 'Fictional', false)",
    );

    const pack = compileProfile(dirs, profileFile);
    expect(await loadRulePack(db, pack)).toBe("inserted");
    expect(await loadRulePack(db, pack)).toBe("already_loaded");
    const rows = await db.select().from(rulePacks).where(eq(rulePacks.jurisdictionCode, "XX"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      version: "2026-11-17.1",
      status: "draft",
      contentHash: pack.content_hash,
    });
    expect(rows[0]?.validFrom.toISOString()).toBe("2026-11-17T00:00:00.000Z");

    writeFileSync(
      profileFile,
      readFileSync(profileFile, "utf8").replace('standard_rate: "0.23"', 'standard_rate: "0.24"'),
    );
    const changed = compileProfile(dirs, profileFile);
    await expect(loadRulePack(db, changed)).rejects.toThrow(
      /already exists with different content; not overwritten/,
    );
    const after = await db.select().from(rulePacks).where(eq(rulePacks.jurisdictionCode, "XX"));
    expect(after.map((r) => r.contentHash)).toEqual([pack.content_hash]);
    await client.close();
  });
});

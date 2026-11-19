import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { loadCatalog } from "./catalog.js";
import { createAdjudicationPack, loadAdjudication } from "./extract/adjudicate.js";
import { type CompareFile, compareRuns, formatCompare, writeCompare } from "./extract/compare.js";
import { knowledgeDirs } from "./extract/dirs.js";
import { createPack } from "./extract/pack.js";
import { pinLatest } from "./extract/pin.js";
import { activateProfile, buildProfile } from "./extract/profile-build.js";
import { loadRun, resolveRunFile } from "./extract/runs.js";
import { formatFindings, verifyAdjudication, verifyRun } from "./extract/verify.js";
import { fetchSources, formatFetchRuns, formatHealth, sourceHealth } from "./fetch/run.js";
import { FsSnapshotStore } from "./fetch/store.js";
import { formatIssues } from "./issues.js";
import { applicableQuestions, loadQuestions } from "./questions.js";
import { formatValidation, validateKnowledge } from "./validate.js";
import { compileProfile, writeRulePack } from "./rulepack/compile.js";
import { loadRulePack, readRulePackFile } from "./rulepack/load.js";
import { type Db, MIGRATIONS_FOLDER } from "@levyrail/db";
import * as dbSchema from "@levyrail/db";

const [command = "validate", ...args] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flagValues = (name: string, count: number): string[] => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.slice(i + 1, i + 1 + count) : [];
};
const positional = args.filter(
  (a, i) => !a.startsWith("--") && !(args[i - 1]?.startsWith("--") ?? false),
);
const dirs = knowledgeDirs(resolve(process.env.LEVYRAIL_KNOWLEDGE_ROOT ?? "knowledge"));
const store = new FsSnapshotStore(
  resolve(process.env.LEVYRAIL_KNOWLEDGE_DATA ?? ".knowledge-data"),
);

function catalogSources() {
  const { catalog, issues } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
  if (issues.length > 0) throw new Error("Source catalog is invalid: run pnpm knowledge:validate");
  return [...catalog.sources.values()];
}

function loadRunOrThrow(arg: string) {
  const file = resolveRunFile(dirs, arg);
  const { run, issues } = loadRun(file);
  if (run === undefined) throw new Error(`Invalid run ${file}:\n${formatIssues(issues)}`);
  return run;
}

/** DATABASE_URL (node-postgres), or a local PGlite directory with --pglite. */
async function openDb(
  pgliteDir: string | undefined,
): Promise<{ db: Db; close: () => Promise<void> }> {
  if (pgliteDir !== undefined) {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const client = new PGlite(pgliteDir);
    const db = drizzle(client, { schema: dbSchema });
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    return { db, close: () => client.close() };
  }
  const url = process.env.DATABASE_URL;
  if (url === undefined) throw new Error("set DATABASE_URL or pass --pglite <dir>");
  const pg = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const pool = new pg.default.Pool({ connectionString: url });
  return { db: drizzle(pool, { schema: dbSchema }), close: () => pool.end() };
}

async function main(): Promise<number> {
  switch (command) {
    case "validate": {
      const result = validateKnowledge(dirs);
      console.log(formatValidation(result));
      return result.issues.length > 0 ? 1 : 0;
    }
    case "fetch": {
      const jur = flag("jurisdiction");
      const id = flag("source");
      const sources = catalogSources().filter(
        (s) => (jur === undefined || s.jurisdiction === jur) && (id === undefined || s.id === id),
      );
      if (sources.length === 0) {
        console.error("No source matches the given --jurisdiction / --source");
        return 2;
      }
      console.log(formatFetchRuns(await fetchSources(sources, store)));
      return 0;
    }
    case "health": {
      const { output, failing } = formatHealth(
        await sourceHealth(catalogSources(), store, new Date()),
      );
      console.log(output);
      return failing ? 1 : 0;
    }
    case "pin": {
      if (positional.length === 0) throw new Error("usage: knowledge:pin <source-id> [...]");
      for (const id of positional) {
        const { pinned, created } = await pinLatest(store, dirs, id);
        console.log(
          `${created ? "pinned" : "already pinned"} ${id}: knowledge/${pinned.path} (${String(pinned.chars)} chars)`,
        );
      }
      return 0;
    }
    case "pack": {
      const jur = positional[0];
      if (jur === undefined) throw new Error("usage: knowledge:pack <JUR>");
      const pack = createPack(dirs, jur, new Date());
      console.log(
        `pack ${pack.packId}: ${String(pack.questions.length)} questions, ${String(pack.snapshots.length)} pinned snapshots`,
      );
      console.log(`instructions: ${resolve(pack.dir, "INSTRUCTIONS.md")}`);
      return 0;
    }
    case "verify-run": {
      const file = positional[0];
      if (file === undefined) throw new Error("usage: knowledge:verify-run <run file>");
      const resolved = resolveRunFile(dirs, file);
      const isAdjudication =
        (parse(readFileSync(resolved, "utf8")) as { adjudication_id?: unknown } | null)
          ?.adjudication_id !== undefined;
      const v = isAdjudication ? verifyAdjudication(dirs, resolved) : verifyRun(dirs, resolved);
      console.log(formatFindings(file, v));
      return v.findings.some((f) => f.level === "error") ? 1 : 0;
    }
    case "compare": {
      const [a, b] = positional;
      if (a === undefined || b === undefined)
        throw new Error("usage: knowledge:compare <run-a> <run-b>");
      const [runA, runB] = [loadRunOrThrow(a), loadRunOrThrow(b)];
      const { catalog } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
      const questions = applicableQuestions(
        loadQuestions(dirs.questionsFile).questions,
        catalog.taxTypes.get(runA.jurisdiction) ?? "vat",
      );
      const c = compareRuns(runA, runB, questions, new Date());
      console.log(formatCompare(c));
      console.log(`written: ${writeCompare(dirs, c)}`);
      return 0;
    }
    case "pack-adjudicate": {
      const file = positional[0];
      if (file === undefined) throw new Error("usage: knowledge:pack-adjudicate <compare file>");
      const c = parse(readFileSync(file, "utf8")) as CompareFile;
      const pack = createAdjudicationPack(
        dirs,
        c,
        loadRunOrThrow(c.run_a),
        loadRunOrThrow(c.run_b),
        new Date(),
      );
      console.log(`adjudication pack ${pack.packId}: ${String(pack.items)} item(s) in ${pack.dir}`);
      return 0;
    }
    case "build-profile": {
      const [a, b] = flagValues("runs", 2);
      if (positional[0] === undefined || a === undefined || b === undefined) {
        throw new Error(
          "usage: knowledge:build-profile <JUR> --runs <a> <b> [--adjudication <file>]",
        );
      }
      const adjFile = flag("adjudication");
      let adjudication;
      if (adjFile !== undefined) {
        const loaded = loadAdjudication(adjFile);
        if (loaded.adjudication === undefined || loaded.issues.length > 0)
          throw new Error(formatIssues(loaded.issues));
        adjudication = loaded.adjudication;
      }
      const { file, profile } = buildProfile(
        dirs,
        loadRunOrThrow(a),
        loadRunOrThrow(b),
        adjudication,
        new Date(),
      );
      console.log(
        `draft profile ${file}: ${String(profile.answers.length)} answered, ${String(profile.open_questions.length)} open`,
      );
      return 0;
    }
    case "activate": {
      const file = positional[0];
      if (file === undefined)
        throw new Error("usage: knowledge:activate <profile file> [--accept-open]");
      const { ok, issues } = activateProfile(dirs, file, {
        acceptOpen: args.includes("--accept-open"),
      });
      console.log(
        ok ? `✓ ${file} is now active` : `✗ ${file} cannot be activated:\n${formatIssues(issues)}`,
      );
      return ok ? 0 : 1;
    }
    case "compile": {
      const file = positional[0];
      if (file === undefined)
        throw new Error("usage: knowledge:compile <profile file> [--valid-from YYYY-MM-DD]");
      const validFrom = flag("valid-from");
      const pack = compileProfile(dirs, file, validFrom === undefined ? {} : { validFrom });
      const { file: out, created } = writeRulePack(dirs, pack);
      console.log(`${created ? "written" : "unchanged"} ${out}`);
      console.log(
        `content_hash ${pack.content_hash}; needs_review: ${String(pack.needs_review.length)} value(s)`,
      );
      return 0;
    }
    case "load-rulepack": {
      const file = positional[0];
      if (file === undefined)
        throw new Error("usage: knowledge:load-rulepack <rulepack.json> [--pglite <dir>]");
      const pack = readRulePackFile(file);
      const { db, close } = await openDb(flag("pglite"));
      try {
        const outcome = await loadRulePack(db, pack);
        console.log(
          `${outcome}: ${pack.meta.jurisdiction} ${pack.meta.version} (${pack.meta.status})`,
        );
      } finally {
        await close();
      }
      return 0;
    }
    default:
      console.error(`Unknown command: ${command}`);
      return 2;
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

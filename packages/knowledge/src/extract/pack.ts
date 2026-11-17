import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadCatalog } from "../catalog.js";
import { applicableQuestions, loadQuestions } from "../questions.js";
import { EU_MEMBERS, type KnowledgeDirs, isoDay, toYaml } from "./dirs.js";
import { listPinned } from "./pin.js";

/** Reads a prompt file and its version marker: first line `<!-- prompt_version: extract-v1 -->`. */
export function readPrompt(dirs: KnowledgeDirs, name: string): { version: string; text: string } {
  const text = readFileSync(join(dirs.promptsDir, name), "utf8");
  const m = /^<!--\s*prompt_version:\s*([a-z0-9-]+)\s*-->/.exec(text);
  if (m?.[1] === undefined) throw new Error(`${name} must start with <!-- prompt_version: ... -->`);
  return { version: m[1], text };
}

/** Next free id <prefix>-<n> among the folders in `dir`. */
export function nextId(dir: string, prefix: string): string {
  const used = existsSync(dir) ? readdirSync(dir) : [];
  let n = 1;
  while (used.includes(`${prefix}-${String(n)}`)) n++;
  return `${prefix}-${String(n)}`;
}

export interface PackSnapshot {
  source: string;
  jurisdiction: string;
  tier: number;
  kind: string;
  title: string;
  url: string;
  snapshot: string;
  path: string;
  chars: number;
}

export interface Pack {
  packId: string;
  dir: string;
  jurisdiction: string;
  promptVersion: string;
  questions: ReturnType<typeof applicableQuestions>;
  snapshots: PackSnapshot[];
}

/**
 * knowledge/packs/<JUR>/<pack-id>/: INSTRUCTIONS.md, questions.yaml (applicable to the
 * jurisdiction's tax type), snapshots.yaml (pinned snapshots allowed as evidence) and pack.yaml.
 * EU Member States also get the EU-level sources.
 */
export function createPack(dirs: KnowledgeDirs, jurisdiction: string, now: Date): Pack {
  const { catalog, issues } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
  if (issues.length > 0) throw new Error("Source catalog is invalid: run pnpm knowledge:validate");
  const taxType = catalog.taxTypes.get(jurisdiction);
  if (taxType === undefined) throw new Error(`No knowledge/sources/${jurisdiction}.yaml`);
  const questions = applicableQuestions(loadQuestions(dirs.questionsFile).questions, taxType);
  const scope = EU_MEMBERS.includes(jurisdiction) ? [jurisdiction, "EU"] : [jurisdiction];
  const snapshots: PackSnapshot[] = [...catalog.sources.values()]
    .filter((s) => scope.includes(s.jurisdiction))
    .flatMap((s) =>
      listPinned(dirs, s.id).map((p) => ({
        source: s.id,
        jurisdiction: s.jurisdiction,
        tier: s.tier,
        kind: s.kind,
        title: s.title,
        url: s.url,
        snapshot: p.sha,
        path: p.path,
        chars: p.chars,
      })),
    );
  if (snapshots.length === 0) {
    throw new Error(
      `No pinned snapshot for ${scope.join(", ")}: run pnpm knowledge:pin <source-id> first`,
    );
  }
  const prompt = readPrompt(dirs, "extract.md");
  const base = join(dirs.packsDir, jurisdiction);
  const packId = nextId(base, `${jurisdiction.toLowerCase()}-${isoDay(now)}`);
  const dir = join(base, packId);
  mkdirSync(dir, { recursive: true });

  const runHint = `knowledge/runs/${jurisdiction}/${jurisdiction.toLowerCase()}-<YYYY-MM-DD>-<a|b>.yaml`;
  writeFileSync(
    join(dir, "pack.yaml"),
    toYaml({
      pack_id: packId,
      jurisdiction,
      tax_type: taxType,
      prompt_version: prompt.version,
      created_at: now.toISOString(),
      questions: questions.length,
      snapshots: snapshots.length,
    }),
  );
  writeFileSync(join(dir, "questions.yaml"), toYaml({ questions }));
  writeFileSync(join(dir, "snapshots.yaml"), toYaml({ snapshots }));
  const table = snapshots
    .map(
      (s) =>
        `| ${s.source} | ${String(s.tier)} | ${s.kind} | \`${s.snapshot}\` | \`knowledge/${s.path}\` | ${String(s.chars)} |`,
    )
    .join("\n");
  writeFileSync(
    join(dir, "INSTRUCTIONS.md"),
    [
      `# Extraction pack ${packId}`,
      "",
      `- Jurisdiction: **${jurisdiction}** (tax type \`${taxType}\`)`,
      `- Prompt version: \`${prompt.version}\` (pack_id and prompt_version go into the run file)`,
      `- Questions: \`${relative(dirs.root, join(dir, "questions.yaml"))}\` (${String(questions.length)})`,
      `- Write the run file to: \`${runHint}\``,
      `- Check it with: \`pnpm knowledge:verify-run <run file>\``,
      "",
      "## Pinned snapshots you may cite",
      "",
      "| source | tier | kind | snapshot sha | file | chars |",
      "| --- | ---: | --- | --- | --- | ---: |",
      table,
      "",
      "---",
      "",
      prompt.text,
    ].join("\n"),
  );
  return { packId, dir, jurisdiction, promptVersion: prompt.version, questions, snapshots };
}

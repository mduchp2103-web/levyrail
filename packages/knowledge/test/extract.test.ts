import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ApiExtractor,
  type ExtractorConfig,
  FsSnapshotStore,
  type KnowledgeDirs,
  type RunAnswer,
  type RunFile,
  SessionExtractor,
  type Transport,
  activateProfile,
  buildProfile,
  compareRuns,
  compareValues,
  createPack,
  knowledgeDirs,
  loadQuestions,
  pinLatest,
  sha256,
  loadCatalog,
  validateProfile,
  verifyAdjudication,
  verifyRun,
} from "../src/index.js";

// Format test data only: fictional jurisdiction XX, made-up sentences in Polish-like wording. NOT LAW.
const REPO = fileURLToPath(new URL("../../../knowledge", import.meta.url));
const ACT = [
  "Art. 41 ust. 1. Stawka podatku wynosi 23%, z zastrzeżeniem ust. 2–12c.",
  "Art. 106e ust. 1. Faktura powinna zawierać:   numer   identyfikacji podatkowej.",
].join("\n");
const GUIDE =
  "Wyjaśnienie: usługi elektroniczne świadczone na rzecz konsumentów podlegają opodatkowaniu.";
const BLOG = "Blog summary: the fictional standard rate is 23 per cent.";
const SHA = { act: sha256(ACT), guide: sha256(GUIDE), blog: sha256(BLOG) };
const NOW = new Date("2026-11-17T12:00:00Z");

let dirs: KnowledgeDirs;
const questions = loadQuestions(join(REPO, "questions.yaml")).questions;

function source(id: string, tier: number, url: string, kind: string): string {
  return `  - { id: ${id}, tier: ${String(tier)}, kind: ${kind}, title: "Fictional ${id}", url: "${url}", language: pl, format: html, frequency: daily }\n`;
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "kroot-"));
  dirs = knowledgeDirs(root);
  mkdirSync(dirs.sourcesDir, { recursive: true });
  writeFileSync(dirs.domainsFile, "XX: [gov.example]\n");
  writeFileSync(
    join(dirs.sourcesDir, "XX.yaml"),
    "jurisdiction: XX\ntax_type: vat\nsources:\n" +
      source("xx-act", 1, "https://laws.gov.example/vat", "law") +
      source("xx-guide", 2, "https://tax.gov.example/vat", "guidance") +
      source("xx-blog", 4, "https://blog.example.org/vat", "secondary"),
  );
  cpSync(join(REPO, "questions.yaml"), dirs.questionsFile);
  cpSync(join(REPO, "prompts"), dirs.promptsDir, { recursive: true });
  for (const [id, text, sha] of [
    ["xx-act", ACT, SHA.act],
    ["xx-guide", GUIDE, SHA.guide],
    ["xx-blog", BLOG, SHA.blog],
  ] as const) {
    mkdirSync(join(dirs.snapshotsDir, id), { recursive: true });
    writeFileSync(join(dirs.snapshotsDir, id, `${sha}.txt`), text);
  }
});

const cite = (quote: string, source = "xx-act", snapshot = SHA.act) => ({
  source,
  snapshot,
  location: "Art. 41 ust. 1",
  quote,
});

/** A run answering every question: Q02 from the act, the rest not_found unless overridden. */
function makeRun(id: string, overrides: Record<string, Partial<RunAnswer>> = {}): RunFile {
  return {
    jurisdiction: "XX",
    run_id: id,
    extractor: "claude-code-session",
    prompt_version: "extract-v1",
    pack_id: "xx-2026-11-17-1",
    started_at: NOW.toISOString(),
    answers: questions.map((q): RunAnswer => {
      const base: RunAnswer =
        q.id === "Q02"
          ? {
              question: q.id,
              status: "answered",
              value: "0.23",
              citations: [cite("Stawka podatku wynosi 23%")],
            }
          : { question: q.id, status: "not_found", citations: [], searched: "xx-act, xx-guide" };
      return { ...base, ...overrides[q.id] };
    }),
  };
}

function writeRun(run: RunFile): string {
  const dir = join(dirs.runsDir, run.jurisdiction);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${run.run_id}.yaml`);
  writeFileSync(file, stringify(run));
  return file;
}

const errorsOf = (run: RunFile) =>
  verifyRun(dirs, writeRun(run)).findings.filter((f) => f.level === "error");

describe("pin and pack", () => {
  it("pins the latest snapshot text once, never overwriting", async () => {
    const store = new FsSnapshotStore(mkdtempSync(join(tmpdir(), "kdata-")));
    const base = {
      source_id: "xx-guide",
      url: "u",
      final_url: "u",
      http_status: 200,
      content_type: "text/html",
    };
    await store.save({
      ...base,
      fetched_at: NOW.toISOString(),
      raw: Buffer.from("<p>x</p>"),
      text: "New guidance text.",
    });
    const first = await pinLatest(store, dirs, "xx-guide");
    expect(first.created).toBe(true);
    expect(readFileSync(join(dirs.root, first.pinned.path), "utf8")).toBe("New guidance text.");
    expect((await pinLatest(store, dirs, "xx-guide")).created).toBe(false);
    await expect(pinLatest(store, dirs, "xx-act")).rejects.toThrow(/No snapshot/);
  });

  it("builds a pack with instructions, applicable questions and pinned snapshots", () => {
    const pack = createPack(dirs, "XX", NOW);
    expect(pack.packId).toBe("xx-2026-11-17-1");
    expect(pack.promptVersion).toBe("extract-v2");
    expect(pack.questions).toHaveLength(42);
    expect(pack.snapshots.map((s) => [s.source, s.snapshot])).toEqual([
      ["xx-act", SHA.act],
      ["xx-guide", SHA.guide],
      ["xx-blog", SHA.blog],
    ]);
    const instructions = readFileSync(join(pack.dir, "INSTRUCTIONS.md"), "utf8");
    expect(instructions).toContain("Answer only from the pinned snapshots");
    expect(instructions).toContain(SHA.act);
    expect(createPack(dirs, "XX", NOW).packId).toBe("xx-2026-11-17-2");
  });
});

describe("verify-run", () => {
  it("accepts verbatim quotes, also when only whitespace differs", () => {
    expect(errorsOf(makeRun("xx-a"))).toEqual([]);
    const spaced = makeRun("xx-b", {
      Q20: {
        status: "answered",
        value: "Required.",
        searched: undefined,
        citations: [cite("Faktura powinna zawierać: numer identyfikacji\n podatkowej.")],
      },
    });
    expect(errorsOf(spaced)).toEqual([]);
  });

  it.each([
    ["one character changed", "Stawka podatku wynosi 22%"],
    ["Polish diacritic dropped", "Faktura powinna zawierac: numer"],
    ["different case", "stawka podatku wynosi 23%"],
  ])("rejects a quote with %s", (_label, quote) => {
    const errors = errorsOf(makeRun("xx-c", { Q02: { citations: [cite(quote)] } }));
    expect(errors.map((e) => [e.question, e.code])).toEqual([["Q02", "quote_not_found"]]);
  });

  it("rejects a snapshot that is not pinned, or pinned for another source", () => {
    const unpinned = errorsOf(
      makeRun("xx-d", {
        Q02: { citations: [cite("Stawka podatku wynosi 23%", "xx-act", sha256("other"))] },
      }),
    );
    expect(unpinned.map((e) => e.code)).toEqual(["snapshot_not_pinned"]);
    const wrongSource = errorsOf(
      makeRun("xx-e", {
        Q02: { citations: [cite("Stawka podatku wynosi 23%", "xx-guide", SHA.act)] },
      }),
    );
    expect(wrongSource.map((e) => e.code)).toEqual(["snapshot_not_pinned"]);
  });

  it("warns weak_basis for tier 4 only, and checks value types", () => {
    const v = verifyRun(
      dirs,
      writeRun(
        makeRun("xx-f", {
          Q02: { citations: [cite("fictional standard rate is 23 per cent", "xx-blog", SHA.blog)] },
        }),
      ),
    );
    expect(v.findings).toEqual([
      expect.objectContaining({ level: "warning", code: "weak_basis", question: "Q02" }),
    ]);
    const typed = errorsOf(makeRun("xx-g", { Q02: { value: 0.23 } }));
    expect(typed.map((e) => e.code)).toEqual(["bad_value"]);
    const missing = makeRun("xx-h");
    missing.answers = missing.answers.filter((a) => a.question !== "Q42");
    expect(errorsOf(missing).map((e) => [e.question, e.code])).toEqual([
      ["Q42", "missing_question"],
    ]);
  });
});

describe("verify-run on an adjudication", () => {
  function writeAdjudication(decisions: unknown[]): string {
    const file = join(dirs.runsDir, "XX", "adjudication-xx.yaml");
    mkdirSync(join(dirs.runsDir, "XX"), { recursive: true });
    writeFileSync(
      file,
      stringify({
        jurisdiction: "XX",
        adjudication_id: "xx-adj-1",
        run_a: "xx-a",
        run_b: "xx-b",
        extractor: "claude-code-session",
        prompt_version: "adjudicate-v2",
        decisions,
      }),
    );
    return file;
  }
  const errors = (file: string) =>
    verifyAdjudication(dirs, file).findings.filter((f) => f.level === "error");
  const newAnswer = (quote: string, fields: Record<string, unknown>) => ({
    question: "Q02",
    decision: "new",
    reason: "Art. 41 ust. 1.",
    answer: { status: "answered", value: "23 %", citations: [cite(quote)], fields },
  });

  it("accepts a, b, unresolved, and a new answer whose citations check", () => {
    const file = writeAdjudication([
      { question: "Q03", decision: "a", reason: "x" },
      { question: "Q06", decision: "unresolved", reason: "x" },
      newAnswer("Stawka   podatku wynosi 23%", { standard_rate: "0.23" }),
    ]);
    expect(errors(file)).toEqual([]);
  });

  it("rejects a new answer with a quote not in the snapshot or with missing fields", () => {
    expect(
      errors(
        writeAdjudication([newAnswer("Stawka podatku wynosi 22%", { standard_rate: "0.22" })]),
      ),
    ).toEqual([expect.objectContaining({ code: "quote_not_found", question: "Q02" })]);
    expect(errors(writeAdjudication([newAnswer("Stawka podatku wynosi 23%", {})]))).not.toEqual([]);
  });

  it("rejects unknown and twice-decided questions, and new without an answer", () => {
    const codes = errors(
      writeAdjudication([
        { question: "Q99", decision: "a", reason: "x" },
        { question: "Q03", decision: "a", reason: "x" },
        { question: "Q03", decision: "b", reason: "x" },
        { question: "Q04", decision: "new", reason: "x" },
      ]),
    ).map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining(["unknown_question", "duplicate", "schema"]));
  });
});

describe("compare", () => {
  it("compares by type", () => {
    expect(compareValues("decimal", "0.23", "0.230")).toBe("agree");
    expect(compareValues("decimal", "0.23", "0.22")).toBe("disagree");
    expect(compareValues("list", ["OSS", "IOSS"], ["IOSS", "OSS"])).toBe("agree");
    expect(compareValues("list", ["OSS"], ["OSS", "IOSS"])).toBe("disagree");
    expect(compareValues("text", "Taxed  where\nthe buyer is.", "Taxed where the buyer is.")).toBe(
      "agree",
    );
    expect(
      compareValues("text", "Taxed where the buyer is.", "Taxed at the buyer's location."),
    ).toBe("needs_adjudication");
    expect(compareValues("boolean", true, false)).toBe("disagree");
    expect(compareValues("enum", "vat", "vat")).toBe("agree");
  });

  it("compares statuses and summarises", () => {
    const a = makeRun("xx-a", {
      Q03: {
        status: "answered",
        value: "0.23",
        searched: undefined,
        citations: [cite("Stawka podatku wynosi 23%")],
      },
    });
    const b = makeRun("xx-b", { Q02: { value: "0.230" } });
    const c = compareRuns(a, b, questions, NOW);
    expect(c.results.find((r) => r.question === "Q02")?.outcome).toBe("agree");
    expect(c.results.find((r) => r.question === "Q03")?.outcome).toBe("disagree");
    expect(c.results.find((r) => r.question === "Q04")?.outcome).toBe("agree");
    expect(c.summary).toEqual({ agree: 41, disagree: 1, needs_adjudication: 0 });
  });
});

describe("build-profile and activate", () => {
  const answered = (value: unknown, quote = "Stawka podatku wynosi 23%") => ({
    status: "answered" as const,
    value,
    searched: undefined,
    citations: [cite(quote)],
  });

  it("handles agree, adjudicated, unresolved and not found; always draft", () => {
    const a = makeRun("xx-a", {
      Q03: answered("0.23"),
      Q06: answered("Where the buyer is."),
      Q07: answered("In XX."),
    });
    const b = makeRun("xx-b", {
      Q03: answered("0.08"),
      Q06: answered("At the buyer's place."),
      Q07: answered("Elsewhere."),
    });
    const adjudication = {
      jurisdiction: "XX",
      adjudication_id: "xx-adj-1",
      run_a: "xx-a",
      run_b: "xx-b",
      extractor: "claude-code-session",
      prompt_version: "adjudicate-v1",
      decisions: [
        { question: "Q03", decision: "a" as const, reason: "Art. 41 ust. 1 says 23%." },
        { question: "Q06", decision: "unresolved" as const, reason: "Needs a reviewer." },
      ],
    };
    const { file, profile } = buildProfile(dirs, a, b, adjudication, NOW);
    expect(file).toMatch(/profiles\/XX\/2026-11-17\.1\.yaml$/);
    expect(profile.status).toBe("draft");
    const q = (id: string) => profile.answers.find((x) => x.question === id);
    expect(q("Q02")).toMatchObject({ value: "0.23", extracted_by: ["xx-a", "xx-b"] });
    expect(q("Q02")?.adjudicated_by).toBeUndefined();
    expect(q("Q02")?.citations).toHaveLength(1); // identical citations deduplicated
    expect(q("Q03")).toMatchObject({ value: "0.23", adjudicated_by: "xx-adj-1" });
    const open = new Map(profile.open_questions.map((o) => [o.question, o.reason]));
    expect(open.get("Q06")).toMatch(/unresolved by adjudication: Needs a reviewer/);
    // Q07 is free text: different wording needs a reader rather than "disagree".
    expect(open.get("Q07")).toMatch(/runs need adjudication; no adjudication yet/);
    expect(open.get("Q42")).toMatch(/not found in the pinned sources by both runs/);
    expect((parse(readFileSync(file, "utf8")) as { status: string }).status).toBe("draft");
  });

  /** Both runs answer every question identically with a valid value. */
  function completeRun(id: string): RunFile {
    const value = (t: string): unknown =>
      ({
        decimal: "0.23",
        boolean: true,
        date: "2027-01-01",
        list: ["a"],
        enum: "vat",
        text: "A rule.",
      })[t];
    const overrides = Object.fromEntries(
      questions.map((qq) => [qq.id, answered(value(qq.answer_type))]),
    );
    return makeRun(id, overrides);
  }

  it("activate accepts a complete two-run profile and switches it to active", () => {
    const { file } = buildProfile(dirs, completeRun("xx-a"), completeRun("xx-b"), undefined, NOW);
    const result = activateProfile(dirs, file);
    expect(result).toEqual({ ok: true, issues: [] });
    expect(readFileSync(file, "utf8")).toMatch(/^status: active$/m);
  });

  it("activate refuses a profile with a missing question", () => {
    const { file } = buildProfile(dirs, makeRun("xx-a"), makeRun("xx-b"), undefined, NOW);
    const result = activateProfile(dirs, file);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.message).join("\n")).toMatch(/active profile is missing Q01/);
    expect(readFileSync(file, "utf8")).toMatch(/^status: draft$/m);
  });

  it("activate --accept-open keeps settled open questions and records it", () => {
    const { file } = buildProfile(dirs, makeRun("xx-a"), makeRun("xx-b"), undefined, NOW);
    expect(activateProfile(dirs, file, { acceptOpen: true })).toEqual({ ok: true, issues: [] });
    const p = parse(readFileSync(file, "utf8")) as {
      status: string;
      open_questions_accepted: boolean;
      open_questions: { question: string; kind: string }[];
    };
    expect(p.status).toBe("active");
    expect(p.open_questions_accepted).toBe(true);
    expect(p.open_questions.every((o) => o.kind === "not_found")).toBe(true);
  });

  it("activate --accept-open still refuses questions pending adjudication", () => {
    const a = makeRun("xx-a", { Q03: answered("0.23") });
    const b = makeRun("xx-b", { Q03: answered("0.08") });
    const { file, profile } = buildProfile(dirs, a, b, undefined, NOW);
    expect(profile.open_questions.find((o) => o.question === "Q03")?.kind).toBe("pending");
    const result = activateProfile(dirs, file, { acceptOpen: true });
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.message).join("\n")).toMatch(/active profile is missing Q03/);
    expect(readFileSync(file, "utf8")).toMatch(/^status: draft$/m);
  });

  it("validates an extract-v2 answer by its fields, not its plain-text value", () => {
    const v2 = (id: string, fields: Record<string, unknown>) => ({
      ...makeRun(id, {
        Q02: { ...answered("The standard rate is 23 %."), fields },
      }),
      prompt_version: "extract-v2",
    });
    const { catalog } = loadCatalog(dirs.sourcesDir, dirs.domainsFile);
    const issuesOf = (fields: Record<string, unknown>) => {
      const { file } = buildProfile(dirs, v2("xx-a", fields), v2("xx-b", fields), undefined, NOW);
      const issues = validateProfile(file, catalog, questions).issues;
      rmSync(file);
      return issues.filter((i) => i.field.startsWith("answers.0"));
    };
    expect(issuesOf({ standard_rate: "0.23" })).toEqual([]);
    expect(issuesOf({ standard_rate: "0.23", rate_note: "x" })).toEqual([
      expect.objectContaining({ field: "answers.0.fields.rate_note" }),
    ]);
  });

  it("activate refuses answers with a single extraction", () => {
    const { file } = buildProfile(dirs, completeRun("xx-a"), completeRun("xx-b"), undefined, NOW);
    const text = readFileSync(file, "utf8").replace(
      /extracted_by:\n\s+- xx-a\n\s+- xx-b/,
      "extracted_by:\n      - xx-a",
    );
    writeFileSync(file, text);
    const result = activateProfile(dirs, file);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.message).join("\n")).toMatch(
      /two independent matching extractions/,
    );
  });
});

describe("extractors", () => {
  const cfg: ExtractorConfig = {
    model: "claude-opus-5-5",
    max_cost_usd: "5.00",
    input_price_per_mtok: "4.00",
    output_price_per_mtok: "20.00",
    max_output_tokens: 1000,
    effort: "high",
    chars_per_token: 3,
  };

  it("SessionExtractor only hands the pack over", async () => {
    const pack = createPack(dirs, "XX", NOW);
    expect(await new SessionExtractor().extract(pack)).toEqual({
      kind: "handoff",
      instructions: join(pack.dir, "INSTRUCTIONS.md"),
    });
  });

  it("ApiExtractor writes the run file with token counts and exact cost (fake client)", async () => {
    const pack = createPack(dirs, "XX", NOW);
    const calls: string[] = [];
    const fake: Transport = (req) => {
      calls.push(req.model);
      expect(req.user).toContain(ACT.slice(0, 20));
      // The pack uses extract-v2: typed data go into fields, value is plain text.
      const answers = makeRun("tmp", {
        Q02: { value: "23 %", fields: { standard_rate: "0.23" } },
      }).answers;
      return Promise.resolve({
        text: "```json\n" + JSON.stringify({ answers }) + "\n```",
        model: "claude-opus-5-5",
        stopReason: "end_turn",
        inputTokens: 1000,
        outputTokens: 200,
      });
    };
    const out = await new ApiExtractor(dirs, cfg, fake, {
      now: () => NOW.getTime(),
      sleep: () => Promise.resolve(),
    }).extract(pack, "xx-2026-11-17-a");
    expect(calls).toEqual(["claude-opus-5-5"]);
    if (out.kind !== "run") throw new Error("expected a run");
    expect(out.run.usage).toEqual({
      input_tokens: 1000,
      output_tokens: 200,
      estimated_cost_usd: "0.008",
    });
    expect(out.run.extractor).toBe("api:claude-opus-5-5");
    expect(existsSync(out.file)).toBe(true);
    expect(verifyRun(dirs, out.file).findings.filter((f) => f.level === "error")).toEqual([]);
  });

  it("ApiExtractor refuses before calling when the estimate exceeds max_cost_usd", async () => {
    const pack = createPack(dirs, "XX", NOW);
    let called = false;
    const fake: Transport = () => {
      called = true;
      return Promise.reject(new Error("should not be called"));
    };
    await expect(
      new ApiExtractor(dirs, { ...cfg, max_cost_usd: "0.001" }, fake).extract(pack, "xx-x"),
    ).rejects.toThrow(/exceeds max_cost_usd/);
    expect(called).toBe(false);
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type KnowledgeDirs,
  type RunAnswer,
  type RunFile,
  checkFields,
  compareRuns,
  knowledgeDirs,
  loadQuestions,
  sameFieldValue,
  sha256,
  verifyRun,
} from "../src/index.js";

// Format test data only: fictional jurisdiction XX. NOT LAW.
const REPO = fileURLToPath(new URL("../../../knowledge", import.meta.url));
const { questions, issues: questionIssues } = loadQuestions(join(REPO, "questions.yaml"));
const byId = new Map(questions.map((q) => [q.id, q]));
const TEXT =
  "Art. 41 ust. 1. Stawka podatku wynosi 23%. Art. 106e ust. 11. Kwoty zaokrągla się do pełnych groszy.";
const SHA = sha256(TEXT);
const NOW = new Date("2026-11-17T12:00:00Z");
let dirs: KnowledgeDirs;

beforeEach(() => {
  dirs = knowledgeDirs(mkdtempSync(join(tmpdir(), "kfields-")));
  mkdirSync(dirs.sourcesDir, { recursive: true });
  writeFileSync(dirs.domainsFile, "XX: [gov.example]\n");
  writeFileSync(
    join(dirs.sourcesDir, "XX.yaml"),
    'jurisdiction: XX\ntax_type: vat\nsources:\n  - { id: xx-act, tier: 1, kind: law, title: "Fictional act", url: "https://laws.gov.example/vat", language: pl, format: html, frequency: daily }\nmissing_tiers:\n  - { tier: 2, reason: "fictional test jurisdiction" }\n',
  );
  writeFileSync(dirs.questionsFile, stringify({ questions }));
  mkdirSync(join(dirs.snapshotsDir, "xx-act"), { recursive: true });
  writeFileSync(join(dirs.snapshotsDir, "xx-act", `${SHA}.txt`), TEXT);
});

const cite = {
  source: "xx-act",
  snapshot: SHA,
  location: "Art. 41 ust. 1",
  quote: "Stawka podatku wynosi 23%.",
};

/** v2 run: Q02 and Q29 answered with fields, everything else not_found. */
function run(
  id: string,
  over: Record<string, Partial<RunAnswer>> = {},
  prompt = "extract-v2",
): RunFile {
  const base: Record<string, RunAnswer> = {
    Q02: {
      question: "Q02",
      status: "answered",
      value: "23 %",
      citations: [cite],
      fields: { standard_rate: "0.23" },
    },
    Q29: {
      question: "Q29",
      status: "answered",
      value: "Rounded to full grosz.",
      citations: [cite],
      fields: { rounding_scope: null, rounding_mode: "half_up", rounding_scale: 2 },
      null_reasons: { rounding_scope: "Not stated whether per line or per total." },
    },
  };
  return {
    jurisdiction: "XX",
    run_id: id,
    extractor: "claude-code-session",
    prompt_version: prompt,
    pack_id: "xx-2026-11-17-1",
    started_at: NOW.toISOString(),
    answers: questions.map((q) => ({
      ...(base[q.id] ?? {
        question: q.id,
        status: "not_found" as const,
        citations: [],
        searched: "xx-act",
      }),
      ...over[q.id],
    })),
  };
}

function errorsOf(r: RunFile) {
  const dir = join(dirs.runsDir, "XX");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${r.run_id}.yaml`);
  writeFileSync(file, stringify(r));
  return verifyRun(dirs, file).findings.filter((f) => f.level === "error");
}

describe("question fields", () => {
  it("all 42 questions have fields and every enum offers other", () => {
    expect(questionIssues).toEqual([]);
    expect(questions).toHaveLength(42);
    for (const q of questions) {
      expect(q.fields.length, q.id).toBeGreaterThan(0);
      for (const f of q.fields) {
        if (f.type === "enum" || f.type === "enum_list")
          expect(f.values, `${q.id}.${f.key}`).toContain("other");
      }
    }
    expect(byId.get("Q06")?.fields).toEqual([
      {
        key: "b2b_place",
        type: "enum",
        values: ["customer_location", "supplier_location", "other"],
      },
    ]);
    expect(byId.get("Q40")?.fields).toEqual([{ key: "summary", type: "text" }]);
  });

  it("checks each field type", () => {
    const q29 = byId.get("Q29")?.fields ?? [];
    expect(
      checkFields(
        q29,
        { rounding_scope: "line", rounding_mode: "half_up", rounding_scale: 2 },
        undefined,
      ),
    ).toEqual([]);
    const bad = checkFields(
      q29,
      { rounding_scope: "row", rounding_mode: "half_up", rounding_scale: "2", extra: 1 },
      undefined,
    );
    expect(bad.map((i) => i.key).sort()).toEqual(["extra", "rounding_scale", "rounding_scope"]);
    const q22 = byId.get("Q22")?.fields ?? [];
    expect(
      checkFields(
        q22,
        { summary_invoice_allowed: true, summary_invoice_max_period: "P1M" },
        undefined,
      ),
    ).toEqual([]);
    expect(
      checkFields(
        q22,
        { summary_invoice_allowed: true, summary_invoice_max_period: "1 month" },
        undefined,
      )[0]?.key,
    ).toBe("summary_invoice_max_period");
  });

  it("compares field values exactly by type", () => {
    const f = (key: string) =>
      questions.flatMap((q) => q.fields).find((x) => x.key === key) ?? {
        key,
        type: "text" as const,
      };
    expect(sameFieldValue(f("standard_rate"), "0.23", "0.230")).toBe(true);
    expect(sameFieldValue(f("standard_rate"), "0.23", "0.22")).toBe(false);
    expect(
      sameFieldValue(
        f("accepted_evidence"),
        ["ip_country", "billing_country"],
        ["billing_country", "ip_country"],
      ),
    ).toBe(true);
    expect(sameFieldValue(f("rounding_scope"), null, null)).toBe(true);
    expect(sameFieldValue(f("rounding_scope"), null, "line")).toBe(false);
  });
});

describe("verify-run with fields (extract-v2)", () => {
  it("accepts complete, typed fields with null reasons", () => {
    expect(errorsOf(run("xx-a"))).toEqual([]);
  });

  it.each([
    [
      "wrong type",
      { Q02: { fields: { standard_rate: 0.23 } } },
      "fields.standard_rate: must be a quoted decimal string",
    ],
    [
      "enum value not allowed",
      { Q29: { fields: { rounding_scope: "row", rounding_mode: "half_up", rounding_scale: 2 } } },
      "fields.rounding_scope: must be one of line, total, other",
    ],
    ["missing field", { Q02: { fields: {} } }, "fields.standard_rate: missing"],
    [
      "null without reason",
      { Q29: { null_reasons: {} } },
      "fields.rounding_scope: null needs a reason",
    ],
    ["no fields at all", { Q02: { fields: undefined } }, "fields.standard_rate: missing"],
  ] as const)("rejects %s", (_label, over, message) => {
    const errors = errorsOf(run("xx-b", over));
    expect(errors.map((e) => e.code)).toContain("bad_field");
    expect(errors.map((e) => e.message).join("\n")).toContain(message);
  });

  it("does not require fields from an extract-v1 run", () => {
    expect(
      errorsOf(
        run(
          "xx-c",
          {
            Q02: { value: "0.23", fields: undefined },
            Q29: { value: "Full grosz.", fields: undefined, null_reasons: undefined },
          },
          "extract-v1",
        ),
      ),
    ).toEqual([]);
  });
});

describe("compare by fields", () => {
  it("agrees when every field matches even if the text differs", () => {
    const c = compareRuns(
      run("xx-a"),
      run("xx-b", { Q02: { value: "The standard rate is twenty-three per cent." } }),
      questions,
      NOW,
    );
    expect(c.basis).toBe("fields");
    expect(c.results.find((r) => r.question === "Q02")).toMatchObject({
      outcome: "agree",
      fields_differ: [],
    });
    expect(c.summary).toEqual({ agree: 42, disagree: 0, needs_adjudication: 0 });
  });

  it("disagrees on one differing field and names it", () => {
    const b = run("xx-b", {
      Q29: { fields: { rounding_scope: null, rounding_mode: "half_even", rounding_scale: 2 } },
    });
    const r = compareRuns(run("xx-a"), b, questions, NOW).results.find((x) => x.question === "Q29");
    expect(r).toMatchObject({ outcome: "disagree", fields_differ: ["rounding_mode"] });
  });

  it("flags extract-v1 runs for a v2 re-run and falls back to the value", () => {
    const c = compareRuns(run("xx-a", {}, "extract-v1"), run("xx-b"), questions, NOW);
    expect(c.basis).toBe("value");
    expect(c.requires_v2_rerun).toEqual(["xx-a (extract-v1)"]);
  });
});

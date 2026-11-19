/** Knowledge V2.1: table fields, fields introduced by a later prompt, RulePack schema 2. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { describe, expect, it } from "vitest";
import {
  type QuestionField,
  checkFields,
  compileProfile,
  fieldProblem,
  knowledgeDirs,
  loadQuestions,
  readRulePackFile,
  sameFieldValue,
} from "../src/index.js";

// Format test data only. NOT LAW.
const REPO = fileURLToPath(new URL("../../../knowledge", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/rulepack/XX/2026-11-17.1.yaml", import.meta.url));

const TABLE: QuestionField = {
  key: "einvoicing_scope",
  type: "table",
  columns: [
    { key: "seller", type: "enum", values: ["resident", "non_resident", "other"] },
    { key: "buyer", type: "enum", values: ["b2b", "b2g", "b2c", "other"] },
    { key: "from", type: "date" },
    { key: "share", type: "decimal" },
    { key: "countries", type: "country_list" },
  ],
};
const row = (o: Record<string, unknown> = {}) => ({
  seller: "resident",
  buyer: "b2b",
  from: "2026-02-01",
  share: "0.5",
  countries: ["PL"],
  ...o,
});

describe("table fields", () => {
  it("accepts typed rows, null cells and an empty table", () => {
    expect(fieldProblem(TABLE, [row(), row({ buyer: "b2c", from: null })])).toBeUndefined();
    expect(fieldProblem(TABLE, [])).toBeUndefined();
  });

  it.each([
    ["not a list", { a: 1 }, /list of rows/],
    ["a row that is not an object", ["x"], /row 1: must be an object/],
    ["an unknown column", [row({ extra: 1 })], /row 1: unknown column extra/],
    ["a missing column", [{ seller: "resident" }], /missing column buyer/],
    ["a bad enum", [row(), row({ buyer: "b2x" })], /row 2: buyer: must be one of/],
    ["a numeric decimal", [row({ share: 0.5 })], /share: must be a quoted decimal/],
    ["a bad date", [row({ from: "1 Feb" })], /from: must be a date/],
  ])("rejects %s", (_n, value, pattern) => {
    expect(fieldProblem(TABLE, value)).toMatch(pattern);
  });

  it("compares tables as sets of rows: order does not matter, content does", () => {
    const a = [row(), row({ buyer: "b2c", share: "0.50", countries: ["DE", "PL"] })];
    const b = [row({ buyer: "b2c", share: "0.5", countries: ["PL", "DE"] }), row()];
    expect(sameFieldValue(TABLE, a, b)).toBe(true);
    expect(sameFieldValue(TABLE, a, [row(), row({ buyer: "b2g" })])).toBe(false);
    expect(sameFieldValue(TABLE, a, [row()])).toBe(false);
    expect(sameFieldValue(TABLE, [row(), row()], [row(), row({ buyer: "b2c" })])).toBe(false);
  });

  it("questions.yaml rejects table columns on another type, and a table without columns", () => {
    const dir = mkdtempSync(join(tmpdir(), "kq-"));
    const q = parse(readFileSync(join(REPO, "questions.yaml"), "utf8")) as {
      questions: { fields: unknown[] }[];
    };
    q.questions[0]?.fields.push({ key: "rows", type: "table" });
    writeFileSync(join(dir, "q.yaml"), stringify(q));
    expect(
      loadQuestions(join(dir, "q.yaml"))
        .issues.map((i) => i.message)
        .join(),
    ).toMatch(/columns go with type table only/);
  });
});

describe("fields introduced by a later prompt (since)", () => {
  const { questions } = loadQuestions(join(REPO, "questions.yaml"));
  const q27 = questions.find((q) => q.id === "Q27");
  const v2 = {
    fx_source: "NBP",
    fx_date_rule: "previous_business_day",
    fx_ecb_alternative_allowed: true,
  };

  it("Q27 asks extract-v3 for fx_date_anchor, income_tax_method_allowed, election_min_months", () => {
    expect(q27?.fields.filter((f) => f.since === 3).map((f) => f.key)).toEqual([
      "fx_date_anchor",
      "income_tax_method_allowed",
      "election_min_months",
    ]);
  });

  it("an extract-v2 answer may leave them out; an extract-v3 answer may not", () => {
    const fields = q27?.fields ?? [];
    expect(checkFields(fields, v2, undefined, 2)).toEqual([]);
    expect(checkFields(fields, v2, undefined, 3).map((i) => i.key)).toEqual([
      "fx_date_anchor",
      "income_tax_method_allowed",
      "election_min_months",
    ]);
    expect(
      checkFields(
        fields,
        {
          ...v2,
          fx_date_anchor: "invoice_date_if_earlier",
          income_tax_method_allowed: true,
          election_min_months: 12,
        },
        undefined,
        3,
      ),
    ).toEqual([]);
    // Given anyway, a later field is still type-checked.
    expect(checkFields(fields, { ...v2, fx_date_anchor: "invoice" }, undefined, 2)).toHaveLength(1);
  });
});

describe("RulePack schema 2", () => {
  const setup = (patch?: (p: Record<string, unknown>) => void) => {
    const dirs = knowledgeDirs(mkdtempSync(join(tmpdir(), "krp2-")));
    cpSync(join(REPO, "questions.yaml"), dirs.questionsFile);
    const file = join(dirs.profilesDir, "XX", "2026-11-17.1.yaml");
    mkdirSync(join(dirs.profilesDir, "XX"), { recursive: true });
    const p = parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
    patch?.(p);
    writeFileSync(file, stringify(p));
    return { dirs, file };
  };

  it("an older profile still compiles; the new values are needs_review, never a default", () => {
    const { dirs, file } = setup();
    const pack = compileProfile(dirs, file);
    expect(pack.meta.schema_version).toBe(2);
    expect(pack.meta.review).toBeUndefined();
    expect(pack.fx.invoice.date_anchor).toMatchObject({ status: "needs_review", value: null });
    expect(pack.needs_review).toEqual(
      expect.arrayContaining([
        "fx.invoice.date_anchor",
        "fx.invoice.election_min_months",
        "fx.invoice.income_tax_method_allowed",
      ]),
    );
  });

  it("carries the profile's review block into meta.review", () => {
    const review = {
      method: "two_extractions_adjudicated",
      reviewed_by: null,
      reviewed_at: null,
      note: "no tax adviser yet",
    };
    const { dirs, file } = setup((p) => {
      p.review = review;
    });
    expect(compileProfile(dirs, file).meta.review).toEqual(review);
  });

  it("a schema-1 pack file (the Polish pack) still validates", () => {
    const pack = readRulePackFile(join(REPO, "rulepacks", "PL", "2026-11-19.1.json"));
    expect(pack.meta.schema_version).toBeUndefined();
    expect(pack.fx.invoice.date_anchor).toBeUndefined();
    expect(pack.meta.status).toBe("active");
  });
});

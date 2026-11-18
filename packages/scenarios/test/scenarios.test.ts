import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDecimal, rational } from "@levyrail/money";
import { describe, expect, it } from "vitest";
import {
  COVERAGE_HEADER,
  ScenarioError,
  computeCoverage,
  loadAllScenarios,
  loadMatrix,
  loadScenario,
  runCheck,
} from "../src/index.js";

// Fixtures use fictional jurisdictions XX/YY/ZZ with made-up numbers: format tests, not law.
const fx = (p: string) => fileURLToPath(new URL(`./fixtures/${p}`, import.meta.url));
const REPO_SCENARIOS = fileURLToPath(new URL("../../../scenarios", import.meta.url));
const matrix = loadMatrix(fx("valid/matrix.yaml"));

/** Issues reported for one invalid fixture file. */
function issuesOf(file: string): { field: string; message: string }[] {
  try {
    loadScenario(fx(`invalid/${file}`), matrix);
  } catch (err) {
    if (err instanceof ScenarioError) return err.issues;
    throw err;
  }
  throw new Error(`${file} unexpectedly valid`);
}

describe("loading a valid scenario", () => {
  it("parses money, rates and tax exactly", () => {
    const s = loadScenario(fx("valid/XX/XX-B2C-0001.yaml"), matrix);
    expect(s.id).toBe("XX-B2C-0001");
    expect(s.draft).toBe(false);
    expect(s.tags).toEqual({ buyer_kind: "consumer", rail: "x402_base", edge: ["none"] });
    expect(s.input.transaction.amount).toEqual(rational(1n, 50n));
    expect(s.input.fx[0]?.rate).toEqual(parseDecimal("0.9210"));
    expect(s.input.context).toEqual({ seller_eu_cross_border_b2c_ytd: rational(8000n) });
    expect(s.expected.rate).toEqual(rational(1n, 5n));
    expect(s.expected.tax).toEqual(rational(3684n, 1_000_000n));
    expect(s.legal_basis[0]?.url).toBe("https://example.org/xx-act");
  });

  it('reads a fraction tax "1/3"', () => {
    const s = loadScenario(fx("valid/XX/XX-B2C-0002.yaml"), matrix);
    expect(s.expected.tax).toEqual(rational(1n, 3n));
    expect(s.tags.edge).toEqual(["refund", "sub_cent_amount"]);
  });

  it("accepts a non-final scenario with a reason instead of tax", () => {
    const s = loadScenario(fx("valid/YY/YY-RC-0001.yaml"), matrix);
    expect(s.expected.status).toBe("needs_review");
    expect(s.expected.reason).toMatch(/VIES unavailable/);
    expect(s.expected.tax).toBeUndefined();
  });

  it("validates a draft file like any other", () => {
    expect(loadScenario(fx("valid/XX/XX-DRAFT-0001.yaml"), matrix).draft).toBe(true);
  });
});

describe("rejecting invalid files", () => {
  it.each([
    ["XX/numeric-amount.yaml", "input.transaction.amount", /quoted string.*0\.02/],
    ["XX/numeric-tax.yaml", "expected.tax", /quoted string/],
    ["XX/numeric-context.yaml", "input.context.seller_eu_cross_border_b2c_ytd", /quoted string/],
    ["XX/bad-id.yaml", "id", /must match/],
    ["YY/id-wrong-folder.yaml", "id", /must start with its folder code "YY-"/],
    ["XX/final-no-basis.yaml", "legal_basis", /at least one legal_basis/],
    ["XX/http-url.yaml", "legal_basis.0.url", /https:\/\//],
    ["XX/unknown-tag.yaml", "tags.rail", /"carrier_pigeon" is not a value of axis rail/],
    ["XX/bad-tax.yaml", "expected.tax", /neither a decimal nor a fraction/],
    ["XX/zero-den-tax.yaml", "expected.tax", /neither a decimal nor a fraction/],
    ["XX/final-missing-fields.yaml", "expected.regime", /required when status is final/],
    ["XX/review-no-reason.yaml", "expected.reason", /needs a legal_basis or an expected.reason/],
    ["XX/broken-yaml.yaml", "(yaml)", /./],
    ["XX/symbol-asset.yaml", "input.transaction.asset", /"USDC" is not a CAIP-19 asset id/],
    ["XX/jurisdiction-not-folder.yaml", "jurisdiction", /"YY" must match its folder "XX"/],
    [
      "XX/rail-mismatch.yaml",
      "tags.rail",
      /"x402_base" must equal input\.transaction\.rail "stripe_acp"/,
    ],
  ])("%s → %s", (file, field, message) => {
    const messages = issuesOf(file)
      .filter((issue) => issue.field === field)
      .map((issue) => issue.message);
    expect(messages.join("\n")).toMatch(message);
  });

  it("reports duplicate ids and stray files across the tree", () => {
    const { issues, scenarios } = loadAllScenarios(fx("duplicate"));
    const byField = (f: string) => issues.filter((issue) => issue.field === f);
    expect(
      byField("id")
        .map((issue) => issue.message)
        .join("\n"),
    ).toMatch(/duplicate id "XX-DUP-0001"/);
    expect(byField("(path)").map((issue) => issue.file)).toEqual([fx("duplicate/stray.yaml")]);
    expect(scenarios).toHaveLength(1);
  });

  it("runCheck lists every problem and exits 1", () => {
    const r = runCheck({ dir: fx("duplicate"), write: false });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/2 problem\(s\)/);
    expect(r.output).toContain("duplicate id");
  });
});

describe("coverage", () => {
  const { scenarios, issues } = loadAllScenarios(fx("valid"));
  const report = computeCoverage(
    matrix,
    scenarios.map((s) => s.scenario),
  );
  const req = (a: string, b: string) => {
    const r = report.requirements.find((x) => x.axes[0] === a && x.axes[1] === b);
    if (r === undefined) throw new Error(`no requirement ${a} × ${b}`);
    return { ...r, missingKeys: r.missing.map((c) => `${c.a}/${c.b}`) };
  };

  it("loads the fixture tree cleanly and excludes drafts", () => {
    expect(issues).toEqual([]);
    expect(scenarios).toHaveLength(5);
    expect(report).toMatchObject({ scenarios: 4, drafts: 1 });
  });

  it("jurisdiction × buyer_kind: draft does not count, later is not missing", () => {
    const r = req("jurisdiction", "buyer_kind");
    expect([r.covered, r.required]).toEqual([2, 4]);
    // XX/business_valid_id is only covered by the draft.
    expect(r.missingKeys).toEqual(["XX/business_valid_id", "YY/consumer"]);
    const later = r.cells.filter((c) => c.later);
    expect(later.map((c) => [c.a, c.b, c.covered])).toEqual([
      ["ZZ", "consumer", true],
      ["ZZ", "business_valid_id", false],
    ]);
  });

  it("jurisdiction × edge uses only per_jurisdiction edges", () => {
    const r = req("jurisdiction", "edge");
    expect([r.covered, r.required]).toEqual([3, 4]);
    expect(r.missingKeys).toEqual(["YY/refund"]);
    expect(r.cells.some((c) => c.b === "sub_cent_amount")).toBe(false);
  });

  it("rail × buyer_kind and rail × edge", () => {
    expect(req("rail", "buyer_kind").missingKeys).toEqual(["generic/business_valid_id"]);
    const re = req("rail", "edge");
    expect([re.covered, re.required]).toEqual([4, 6]);
    expect(re.missingKeys).toEqual(["x402_base/refund", "x402_base/sub_cent_amount"]);
    expect(report.missing).toBe(2 + 1 + 1 + 2);
  });
});

describe("runCheck", () => {
  it("--strict exits 1 while cells are missing; default does not", () => {
    expect(runCheck({ dir: fx("valid"), write: false }).exitCode).toBe(0);
    const strict = runCheck({ dir: fx("valid"), strict: true, write: false });
    expect(strict.exitCode).toBe(1);
    expect(strict.output).toMatch(/--strict: 6 cell\(s\) still missing/);
  });

  it("prints a compact report and writes COVERAGE.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "scenarios-"));
    cpSync(fx("valid"), dir, { recursive: true });
    const r = runCheck({ dir });
    expect(r.output).toContain("jurisdiction × buyer_kind: 2/4 covered (later, not required: 1/2)");
    expect(r.output).toContain("missing business_valid_id: XX");
    const md = readFileSync(join(dir, "COVERAGE.md"), "utf8");
    expect(md.split("\n")[0]).toBe(COVERAGE_HEADER);
    expect(md).toContain("| ZZ (later) | 1/2 | business_valid_id |");
    expect(md).toContain("| jurisdiction × edge | 3 | 4 | 1/2 |");
  });

  it("runs on the repository's scenarios/ folder and reports 0 scenarios", () => {
    const r = runCheck({ dir: REPO_SCENARIOS, write: false });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("Scenarios: 0 (drafts excluded: 0)");
    expect(r.output).toContain(
      "jurisdiction × buyer_kind: 0/185 covered (later, not required: 0/5)",
    );
    expect(r.output).toContain("jurisdiction × edge: 0/222 covered (later, not required: 0/6)");
    expect(r.output).toContain("rail × buyer_kind: 0/45 covered");
    expect(r.output).toContain("rail × edge: 0/108 covered");
    const real = loadMatrix(join(REPO_SCENARIOS, "matrix.yaml"));
    expect(real.axes.jurisdiction).toHaveLength(38);
    expect(real.axes.jurisdiction.filter((j) => j.later).map((j) => j.value)).toEqual(["US"]);
  });
});

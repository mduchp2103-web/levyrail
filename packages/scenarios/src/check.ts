import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeCoverage } from "./coverage.js";
import { loadAllScenarios } from "./load.js";
import { formatConsole, formatMarkdown } from "./report.js";

export interface CheckOptions {
  dir: string;
  strict?: boolean;
  /** Write <dir>/COVERAGE.md (default true). */
  write?: boolean;
}

export interface CheckResult {
  exitCode: 0 | 1;
  output: string;
}

/** `pnpm scenarios:check`: validate every file, then report coverage. */
export function runCheck({ dir, strict = false, write = true }: CheckOptions): CheckResult {
  const { matrix, scenarios, issues } = loadAllScenarios(dir);
  if (issues.length > 0) {
    const lines = issues.map((i) => `  ${i.file}\n    ${i.field}: ${i.message}`);
    return {
      exitCode: 1,
      output: `✗ ${issues.length} problem(s) in scenario files:\n${lines.join("\n")}`,
    };
  }
  const report = computeCoverage(
    matrix,
    scenarios.map((s) => s.scenario),
  );
  if (write) writeFileSync(join(dir, "COVERAGE.md"), formatMarkdown(report));
  const output = `✓ ${scenarios.length} scenario file(s) valid\n${formatConsole(report)}`;
  if (strict && report.missing > 0) {
    return {
      exitCode: 1,
      output: `${output}\n\n✗ --strict: ${report.missing} cell(s) still missing`,
    };
  }
  return { exitCode: 0, output };
}

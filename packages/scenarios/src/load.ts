import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { YAMLError, parse } from "yaml";
import { AXES, type Matrix, coordinates, loadMatrix } from "./matrix.js";
import { type Scenario, scenarioSchema } from "./schema.js";

export interface ScenarioIssue {
  file: string;
  field: string;
  message: string;
}

export class ScenarioError extends Error {
  constructor(readonly issues: ScenarioIssue[]) {
    super(issues.map((i) => `${i.file}: ${i.field}: ${i.message}`).join("\n"));
  }
}

export interface LoadedScenario {
  file: string;
  scenario: Scenario;
}

/** Tag and jurisdiction values must exist in the coverage matrix. */
function matrixIssues(file: string, s: Scenario, matrix: Matrix): ScenarioIssue[] {
  const issues: ScenarioIssue[] = [];
  const coords = coordinates(s);
  for (const axis of AXES) {
    const allowed = new Set(matrix.axes[axis].map((v) => v.value));
    for (const value of coords[axis]) {
      if (!allowed.has(value)) {
        issues.push({
          file,
          field: axis === "jurisdiction" ? "jurisdiction" : `tags.${axis}`,
          message: `"${value}" is not a value of axis ${axis} in matrix.yaml`,
        });
      }
    }
  }
  return issues;
}

function check(file: string, matrix?: Matrix): { scenario?: Scenario; issues: ScenarioIssue[] } {
  let raw: unknown;
  try {
    raw = parse(readFileSync(file, "utf8"));
  } catch (err) {
    const message = err instanceof YAMLError || err instanceof Error ? err.message : String(err);
    return { issues: [{ file, field: "(yaml)", message }] };
  }
  const result = scenarioSchema.safeParse(raw);
  if (!result.success) {
    return {
      issues: result.error.issues.map((i) => ({
        file,
        field: i.path.length > 0 ? i.path.join(".") : "(root)",
        message: i.message,
      })),
    };
  }
  const s = result.data;
  const issues: ScenarioIssue[] = [];
  const folder = basename(dirname(file));
  if (!s.id.startsWith(`${folder}-`)) {
    issues.push({
      file,
      field: "id",
      message: `id "${s.id}" must start with its folder code "${folder}-"`,
    });
  }
  if (s.jurisdiction !== folder) {
    issues.push({
      file,
      field: "jurisdiction",
      message: `"${s.jurisdiction}" must match its folder "${folder}" (coverage is counted by this field)`,
    });
  }
  if (s.tags.rail !== s.input.transaction.rail) {
    issues.push({
      file,
      field: "tags.rail",
      message: `"${s.tags.rail}" must equal input.transaction.rail "${s.input.transaction.rail}"`,
    });
  }
  if (matrix !== undefined) issues.push(...matrixIssues(file, s, matrix));
  return { scenario: s, issues };
}

/** Reads and validates one scenario file; throws ScenarioError listing every problem. */
export function loadScenario(file: string, matrix?: Matrix): Scenario {
  const { scenario, issues } = check(file, matrix);
  if (issues.length > 0 || scenario === undefined) throw new ScenarioError(issues);
  return scenario;
}

export interface LoadAllResult {
  matrix: Matrix;
  scenarios: LoadedScenario[];
  issues: ScenarioIssue[];
}

const isYaml = (name: string) => name.endsWith(".yaml") || name.endsWith(".yml");

/** Validates every scenarios/<JUR>/*.yaml against the schema and dir/matrix.yaml. */
export function loadAllScenarios(dir: string): LoadAllResult {
  const matrix = loadMatrix(join(dir, "matrix.yaml"));
  const scenarios: LoadedScenario[] = [];
  const issues: ScenarioIssue[] = [];
  const seen = new Map<string, string>();

  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        const file = join(path, name);
        if (statSync(file).isDirectory()) {
          issues.push({ file, field: "(path)", message: "scenario folders must not be nested" });
          continue;
        }
        if (!isYaml(name)) continue;
        const r = check(file, matrix);
        issues.push(...r.issues);
        if (r.scenario === undefined) continue;
        const first = seen.get(r.scenario.id);
        if (first !== undefined) {
          issues.push({
            file,
            field: "id",
            message: `duplicate id "${r.scenario.id}" (also in ${first})`,
          });
          continue;
        }
        seen.set(r.scenario.id, file);
        if (r.issues.length === 0) scenarios.push({ file, scenario: r.scenario });
      }
    } else if (isYaml(entry) && entry !== "matrix.yaml") {
      issues.push({
        file: path,
        field: "(path)",
        message: "scenario files belong in scenarios/<JUR>/",
      });
    }
  }
  return { matrix, scenarios, issues };
}

export const hasMatrix = (dir: string): boolean => existsSync(join(dir, "matrix.yaml"));

import { type AxisName, type AxisValue, type Matrix, coordinates } from "./matrix.js";
import type { Scenario } from "./schema.js";

export interface Cell {
  a: string;
  b: string;
  later: boolean;
  covered: boolean;
}

export interface RequirementCoverage {
  axes: [AxisName, AxisName];
  cells: Cell[];
  required: number;
  covered: number;
  missing: Cell[];
}

export interface CoverageReport {
  scenarios: number;
  drafts: number;
  requirements: RequirementCoverage[];
  missing: number;
}

/** Values of `axis` that take part when paired with `other`: edges paired with
 * jurisdictions are limited to those marked `per_jurisdiction: true`. */
function values(matrix: Matrix, axis: AxisName, other: AxisName): AxisValue[] {
  const all = matrix.axes[axis];
  return axis === "edge" && other === "jurisdiction" ? all.filter((v) => v.perJurisdiction) : all;
}

/** Pairwise coverage. Drafts never count; cells touching a `later` value are never missing. */
export function computeCoverage(matrix: Matrix, scenarios: readonly Scenario[]): CoverageReport {
  const counted = scenarios.filter((s) => !s.draft);
  const requirements = matrix.requirements.map(([a, b]): RequirementCoverage => {
    const hit = new Set<string>();
    for (const s of counted) {
      const c = coordinates(s);
      for (const x of c[a]) for (const y of c[b]) hit.add(`${x}\u0000${y}`);
    }
    const cells: Cell[] = [];
    for (const x of values(matrix, a, b)) {
      for (const y of values(matrix, b, a)) {
        cells.push({
          a: x.value,
          b: y.value,
          later: x.later || y.later,
          covered: hit.has(`${x.value}\u0000${y.value}`),
        });
      }
    }
    const required = cells.filter((c) => !c.later);
    return {
      axes: [a, b],
      cells,
      required: required.length,
      covered: required.filter((c) => c.covered).length,
      missing: required.filter((c) => !c.covered),
    };
  });
  return {
    scenarios: counted.length,
    drafts: scenarios.length - counted.length,
    requirements,
    missing: requirements.reduce((n, r) => n + r.missing.length, 0),
  };
}

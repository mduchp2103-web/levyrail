// §6.3b of the spec names the problem codes of ADR-017 in "Problem answers (added to `PROBLEMS` by C2
// with the routes)". `insufficient_role` is added with the first route that answers it (the audit
// export, ADR-027 §2.7): it is in PROBLEMS with the status and retry flag of the table, and its
// member `required_role` is in the Problem object. `not_account_holder` came with
// `POST /v1/clients` (§2.5). `last_owner` is not added until the route that answers it is (the
// members routes); this test says so, so that the
// day one of them is added without its row, or a row loses its code, it fails.
import { readFileSync } from "node:fs";
import { PROBLEMS, Problem, problem } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";

const spec = readFileSync(new URL("../../docs/api-spec-v1.md", import.meta.url), "utf8");
const start = spec.indexOf("Problem answers (added to `PROBLEMS` by C2 with the routes):");
const rows = [
  ...spec
    .slice(start, spec.indexOf("\n\n", spec.indexOf("| `not_account_holder`", start)))
    .matchAll(/^\| `([a-z_]+)` *\| (\d{3}) +\| (yes|no) +\|/gm),
].map((m) => ({ code: m[1] as string, status: Number(m[2]), retryable: m[3] === "yes" }));
const table = PROBLEMS as Record<string, { status: number; retryable: boolean } | undefined>;
const LATER = ["last_owner"];

describe("the problem codes of ADR-017 (§6.3b)", () => {
  it("the table lists the three codes", () => {
    expect(rows.map((r) => r.code)).toEqual([
      "insufficient_role",
      "last_owner",
      "not_account_holder",
    ]);
  });

  it("insufficient_role is a 403 that is not retryable", () => {
    expect(PROBLEMS.insufficient_role).toMatchObject({ status: 403, retryable: false });
  });

  it("every row whose code is in PROBLEMS has the status and retry flag of the table", () => {
    for (const r of rows.filter((x) => !LATER.includes(x.code))) {
      const def = table[r.code];
      expect(def, r.code).toBeDefined();
      expect({ status: def?.status, retryable: def?.retryable }, r.code).toEqual({
        status: r.status,
        retryable: r.retryable,
      });
    }
  });

  it("last_owner is not in PROBLEMS yet", () => {
    for (const c of LATER) expect(table[c], c).toBeUndefined();
  });

  it("required_role belongs to an insufficient_role only, rows to an export_too_large only", () => {
    const ok = problem("insufficient_role", { required_role: "admin" });
    expect(Problem.safeParse(ok).success).toBe(true);
    expect(Problem.safeParse(problem("csrf_failed", { required_role: "admin" })).success).toBe(
      false,
    );
    expect(Problem.safeParse({ ...ok, required_role: "root" }).success).toBe(false);
    const big = problem("export_too_large", { rows: 73_001 });
    expect(Problem.safeParse(big).success).toBe(true);
    expect(Problem.safeParse(problem("csrf_failed", { rows: 5 })).success).toBe(false);
    expect(Problem.safeParse({ ...big, rows: -1 }).success).toBe(false);
    expect(Problem.safeParse({ ...big, rows: 1.5 }).success).toBe(false);
  });
});

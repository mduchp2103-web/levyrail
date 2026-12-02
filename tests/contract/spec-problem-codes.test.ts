// §4.10 of the spec names the problem codes of delegated mode; every one is in PROBLEMS with the
// status and the retry flag the table says (C1's confirmation of §4, #278), and the old name
// `hold_not_startable` is gone before the freeze.
import { readFileSync } from "node:fs";
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";

const spec = readFileSync(new URL("../../docs/api-spec-v1.md", import.meta.url), "utf8");
const section = spec.slice(spec.indexOf("### 4.10 "), spec.indexOf("### 4.11 "));
const rows = [...section.matchAll(/^\| `([a-z_]+)`[^|]*\| (\d{3}) +\| (yes|no) +\|/gm)].map(
  (m) => ({
    code: m[1] as string,
    status: Number(m[2]),
    retryable: m[3] === "yes",
  }),
);

describe("the problem codes of §4.10", () => {
  it("lists the codes of the table", () => {
    expect(rows.length).toBeGreaterThanOrEqual(15);
  });

  it("are all in PROBLEMS with the status and retry flag of the table", () => {
    const table = PROBLEMS as Record<string, { status: number; retryable: boolean } | undefined>;
    for (const r of rows) {
      const def = table[r.code];
      expect(def, r.code).toBeDefined();
      expect({ status: def?.status, retryable: def?.retryable }, r.code).toEqual({
        status: r.status,
        retryable: r.retryable,
      });
    }
  });

  it("lists in §4.10 every code that problem.ts declares for delegated mode", () => {
    const source = readFileSync(
      new URL("../../packages/contracts/src/problem.ts", import.meta.url),
      "utf8",
    );
    const block = source.slice(
      source.indexOf("// Delegated mode"),
      source.indexOf("cms_unavailable:"),
    );
    const declared = [...block.matchAll(/^ {2}([a-z_]+): \{/gm)].map((m) => m[1]);
    expect(declared.length).toBe(11);
    for (const code of declared)
      expect(
        rows.map((r) => r.code),
        code,
      ).toContain(code);
  });

  it("has `hold_expired` and `budget_blocked` for a token that cannot start, not `hold_not_startable`", () => {
    expect(spec).not.toContain("hold_not_startable");
    expect(Object.keys(PROBLEMS)).toContain("hold_expired");
    expect(Object.keys(PROBLEMS)).not.toContain("hold_not_startable");
  });
});

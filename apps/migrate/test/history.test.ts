// Issue #285: drizzle's migrator applies only the files later than the newest recorded row, so a
// file of the build that was never applied (another branch migrated this database, or a migration
// merged with an earlier journal time) is skipped silently. The job compares the whole history.
// Two-tenant data: N/A (migration bookkeeping, no tenant row).
import { describe, expect, it } from "vitest";
import { HISTORY_DIVERGED, HISTORY_INCOMPLETE, historyProblem } from "../src/history.js";

const local = [
  { hash: "a".repeat(64), folderMillis: 1000 },
  { hash: "b".repeat(64), folderMillis: 2000 },
  { hash: "c".repeat(64), folderMillis: 3000 },
];
const row = (hash: string, createdAt: string) => ({ hash: hash.repeat(64), createdAt });
const [ra, rb, rc] = [row("a", "1000"), row("b", "2000"), row("c", "3000")];
const applied = [ra, rb, rc];

describe("history of a database against the build's migrations (#285)", () => {
  it("accepts the build's own history, in any order of rows", () => {
    expect(historyProblem(local, applied, "after")).toBeNull();
    expect(historyProblem(local, [...applied].reverse(), "after")).toBeNull();
  });

  it("before migrating, a database that is behind (or empty) is fine", () => {
    expect(historyProblem(local, [], "before")).toBeNull();
    expect(historyProblem(local, applied.slice(0, 1), "before")).toBeNull();
  });

  it("after migrating, every file of the build must be recorded", () => {
    expect(historyProblem(local, [], "after")).toBe(HISTORY_INCOMPLETE);
    expect(historyProblem(local, applied.slice(0, 2), "after")).toBe(HISTORY_INCOMPLETE);
    // the case of the issue: the newest file is missing and a later foreign row hides it
    expect(historyProblem(local, [...applied.slice(0, 2), row("f", "3060")], "after")).toBe(
      HISTORY_INCOMPLETE,
    );
    // a file in the middle that was skipped
    expect(historyProblem(local, [ra, rc], "after")).toBe(HISTORY_INCOMPLETE);
  });

  it("a recorded migration the build does not have, not later than the build's newest, is another history", () => {
    for (const at of ["1", "1000", "1500", "2999", "3000"])
      for (const phase of ["before", "after"] as const)
        expect([at, historyProblem(local, [...applied, row("f", at)], phase)]).toEqual([
          at,
          HISTORY_DIVERGED,
        ]);
    // also when the database is behind: refused before anything is applied on top of it
    expect(historyProblem(local, [ra, row("f", "1500")], "before")).toBe(HISTORY_DIVERGED);
  });

  it("rows later than the build's newest file are a rollback to an older build: allowed", () => {
    for (const phase of ["before", "after"] as const)
      expect(
        historyProblem(local, [...applied, row("f", "3001"), row("e", "9000000000000")], phase),
      ).toBeNull();
  });

  it("compares times as whole numbers, not as text or floats", () => {
    const big = [{ hash: "a".repeat(64), folderMillis: 1764547200000 }];
    expect(historyProblem(big, [row("a", "1764547200000"), row("f", "999")], "after")).toBe(
      HISTORY_DIVERGED, // "999" > "1764547200000" as text
    );
    expect(
      historyProblem(big, [row("a", "1764547200000"), row("f", "1764547200001")], "after"),
    ).toBeNull();
  });

  it("a build without migrations is refused: nothing to compare with", () => {
    expect(historyProblem([], applied, "before")).toBe(HISTORY_INCOMPLETE);
  });

  it("the messages are fixed text: no hash and no time", () => {
    for (const m of [HISTORY_DIVERGED, HISTORY_INCOMPLETE]) expect(m).not.toMatch(/[0-9]/);
  });
});

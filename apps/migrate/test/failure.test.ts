// F16-36, without a database: which migration a failed statement is from, and what is a code.
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import { MigrateError, failureCode, migrateDiagnostic } from "../src/config.js";
import { TRIES, migrationFailure, whileBusy } from "../src/failure.js";

const NAMES = ["0000_first", "0001_second", "0002_third"];
const LOCAL = [
  { hash: "a", folderMillis: 10, sql: ["GRANT x", "CREATE a"] },
  { hash: "b", folderMillis: 20, sql: ["GRANT x", "LOCK b"] },
  { hash: "c", folderMillis: 30, sql: ["GRANT x", "CREATE c"] },
];
const failed = (query: string, code?: string) =>
  new DrizzleQueryError(
    query,
    [],
    Object.assign(new Error("canary-text"), code === undefined ? {} : { code }),
  );
const said = (e: unknown, recorded: number) =>
  migrateDiagnostic(migrationFailure(e, LOCAL, NAMES, recorded));

describe("the migration a failure is from", () => {
  it("is the file that holds the statement, with its SQLSTATE", () => {
    expect(said(failed("LOCK b", "55P03"), 10)).toBe(
      "MigrateError: a statement of migration 0001_second failed (55P03); no migration of this run was applied",
    );
    expect(said(failed("LOCK b"), 10)).toMatch(/0001_second failed \(no code\)/);
  });

  it("is looked for among the files this run applies only, and says when several hold it", () => {
    expect(said(failed("GRANT x", "42704"), 10)).toMatch(/at or after migration 0001_second/);
    expect(said(failed("GRANT x", "42704"), 20)).toMatch(/a statement of migration 0002_third/);
  });

  it("is not guessed: another statement, or an error that is no query, keeps its code only", () => {
    expect(said(failed("CREATE a", "42501"), 10)).toBe(
      "migration job stopped: unexpected error (42501; details withheld)",
    );
    expect(said(new Error("canary-text"), 0)).toBe(
      "migration job stopped: unexpected error (details withheld)",
    );
    expect(said(new MigrateError("kept"), 0)).toBe("MigrateError: kept");
  });
});

describe("a code", () => {
  const withCode = (code: unknown) => Object.assign(new Error("x"), { code });
  it("is a SQLSTATE or a system word, of the error or its cause; nothing else is shown", () => {
    expect(failureCode(withCode("40P01"))).toBe("40P01");
    expect(failureCode(withCode("ECONNREFUSED"))).toBe("ECONNREFUSED");
    expect(failureCode(new Error("x", { cause: withCode("ENOTFOUND") }))).toBe("ENOTFOUND");
    for (const bad of ["pw-canary", "postgres://o:p@h/d", "40p01", "", 42, null])
      expect(failureCode(withCode(bad)), String(bad)).toBeNull();
  });
});

describe("F16-33: another try", () => {
  const withCode = (code?: string) =>
    Object.assign(new Error("x"), code === undefined ? {} : { code });
  const tries = async (codes: (string | undefined)[]) => {
    let n = 0;
    const end = await whileBusy(
      () => {
        const code = codes[n++];
        return code === undefined ? Promise.resolve() : Promise.reject(withCode(code));
      },
      { pauseMs: 0 },
    ).then(
      () => "done",
      (e: unknown) => failureCode(e),
    );
    return [n, end];
  };
  it("follows a deadlock or a busy lock only, three tries at most", async () => {
    expect(await tries(["40P01", "55P03", undefined])).toEqual([3, "done"]);
    expect(await tries(["40P01", "40P01", "40P01", undefined])).toEqual([TRIES, "40P01"]);
    for (const code of ["42P07", "57P01", "57014", "23505", "ECONNRESET"])
      expect(await tries([code, undefined]), code).toEqual([1, code]);
  });
});

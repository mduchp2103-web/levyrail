// #2419: the SQLSTATE of an error is the database's own answer; the errno of a broken connection
// has the same five-character shape and is not one (`EPIPE`, `EPERM`, `EBUSY`, `E2BIG`).
import { describe, expect, it } from "vitest";
import { sqlState } from "../src/sql-state.js";

const withCode = (code: string, cause?: unknown) => Object.assign(new Error("x"), { code, cause });

describe("sqlState", () => {
  it.each([
    "55P03",
    "23505",
    "40001",
    "42501",
    "XX001",
    "LR001",
    "57014",
    "08006",
    "0A000",
    "F0000",
    "HV000",
    "P0001",
    "P0002",
  ])("%s is a SQLSTATE, at the top and through a wrapper", (code) => {
    expect(sqlState(withCode(code))).toBe(code);
    expect(sqlState(new Error("wrapped", { cause: withCode(code) }))).toBe(code);
  });

  it.each(["EPIPE", "EPERM", "EBUSY", "E2BIG", "ESRCH", "EROFS", "EINTR", "EXDEV"])(
    "%s is an operating-system errno (a broken connection among them), not an answer of the database",
    (code) => {
      expect(sqlState(withCode(code))).toBeUndefined();
      expect(sqlState(new Error("wrapped", { cause: withCode(code) }))).toBeUndefined();
    },
  );

  it("an errno at the top does not hide the SQLSTATE below it, and nothing else matches", () => {
    expect(sqlState(withCode("EPIPE", withCode("40001")))).toBe("40001");
    for (const bad of ["55p03", "5503", "55P031", "ECONNRESET", "", 55003, null, undefined, {}]) {
      expect(sqlState(typeof bad === "string" ? withCode(bad) : bad)).toBeUndefined();
    }
  });

  it("a cause that points back at itself ends", () => {
    const loop: { code: string; cause?: unknown } = { code: "EPIPE" };
    loop.cause = loop;
    expect(sqlState(loop)).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { sqlStateOf } from "../src/receipt-signer.js";

const withCode = (code: string): Error => Object.assign(new Error(code), { code });

describe("sqlStateOf: only an answer from the database is a SQLSTATE", () => {
  it.each([
    "EPIPE",
    "EPERM",
    "EBUSY",
    "E2BIG",
    "EAGAIN",
    "EBADF",
    "EEXIST",
    "EMFILE",
    "ENOENT",
    "ENOMEM",
  ])("a five-character Node errno (%s) is no SQLSTATE: the outcome stays unknown", (code) => {
    expect(sqlStateOf(withCode(code))).toBeUndefined();
    // Also under a wrapper, as drizzle wraps pg's error in `cause`.
    expect(sqlStateOf(Object.assign(new Error("wrapped"), { cause: withCode(code) }))).toBe(
      undefined,
    );
  });

  it("an errno does not hide a SQLSTATE further down the cause chain", () => {
    const pg = withCode("55P03");
    expect(sqlStateOf(Object.assign(withCode("EPIPE"), { cause: pg }))).toBe("55P03");
  });

  it.each(["55P03", "0A000", "23505", "40001", "P0001", "XX000", "LRV05", "HV000", "F0000"])(
    "a SQLSTATE (%s) still reads as the database's answer",
    (code) => {
      expect(sqlStateOf(withCode(code))).toBe(code);
    },
  );
});

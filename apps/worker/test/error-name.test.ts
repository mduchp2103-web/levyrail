// R6PD-6: a log line of the worker takes an error's class name only when it is a short plain word.
// A name can be set to any text, and a library may put a URL or a tenant's words there.
import { expect, it } from "vitest";
import { errorLabel } from "../src/error-label.js";

const named = (name: unknown, more: object = {}) =>
  Object.assign(new Error("the message"), { name, ...more });

it.each([
  ["a connection URL", "postgres://app:secret@db.internal/levyrail"],
  ["words", "Contract of Ms Example"],
  ["a second line", "TypeError\nworker chat edit failed: none"],
  ["a control character", "Type\u001b[2JError"],
  ["65 letters", "E".repeat(65)],
  ["nothing", ""],
  ["not a string", { secret: 1 }],
])("a name that is %s is written as the word error", (_what, name) => {
  expect(errorLabel(named(name))).toBe("error");
  // the SQLSTATE of the driver is still there, also from a cause
  expect(errorLabel(named(name, { code: "57P01" }))).toBe("error 57P01");
  expect(errorLabel(named(name, { cause: { code: "40001" } }))).toBe("error 40001");
});

it("a class name stays as it is, and a thrown value that is no error says only that", () => {
  expect(errorLabel(new TypeError("x"))).toBe("TypeError");
  expect(errorLabel(named("E".repeat(64)))).toBe("E".repeat(64));
  expect(errorLabel(named("DrizzleQueryError", { cause: { code: "57P01" } }))).toBe("DrizzleQueryError 57P01"); // prettier-ignore
  for (const x of ["postgres://a:b@c", null, undefined, { name: "Secret" }])
    expect(errorLabel(x)).toBe("error");
});

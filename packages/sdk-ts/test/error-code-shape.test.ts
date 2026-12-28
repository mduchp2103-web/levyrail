// The message of an error is what ends up in a log: a server's `code` is named there only when it
// has the shape of one. The same rule as the Python SDK.
import { expect, it } from "vitest";
import { LevyrailError } from "../src/index.js";

const failed = (code: string) =>
  new LevyrailError({ status: 400, code, retryable: false, attempts: 1 });

it.each(["invalid_payload", "unknown", "a.new:code-9", "x".repeat(64)])("%s is named", (code) => {
  expect(failed(code)).toMatchObject({ message: `${code} (400)`, code });
});

it.each([
  ["a line of its own", "bad\nINFO approved"],
  ["a terminal escape", "\u001b[31mbad"],
  ["a line at its end", "bad\n"],
  ["nothing", ""],
  ["a very long text", "x".repeat(900_000)],
])("%s is not; `code` stays as it was sent", (_name, code) => {
  expect(failed(code)).toMatchObject({ message: "invalid_code (400)", code });
});

it("a `detail` that is a code is named too: it says what is wrong with the payload", () => {
  const e = (detail: string) =>
    new LevyrailError({ status: 422, code: "invalid_payload", detail, retryable: false, attempts: 1 }); // prettier-ignore
  expect(e("invalid_parent").message).toBe("invalid_payload: invalid_parent (422)");
  for (const text of [
    "The title is too long",
    "bad\nINFO approved",
    "",
    `lr_test_agent001_${"k".repeat(42)}A`,
    "0b8c1a52-7d0e-4f6b-9a51-3c2d1e0f9a8b",
  ])
    expect(e(text)).toMatchObject({ message: "invalid_payload (422)", detail: text });
  expect(e(null as unknown as string).message).toBe("invalid_payload (422)");
});

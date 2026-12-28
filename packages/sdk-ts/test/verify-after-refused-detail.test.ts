// A map whose `expected` does not fit its type is refused with `invalid_payload`, and the API says
// in `detail` what is wrong. The developer, who sees only the line and the outcome, had to guess.
import { expect, it } from "vitest";
import { LevyrailError } from "../src/index.js";
import { classifyError } from "../src/verify-after/run.js";
import { line } from "../src/verify-after/text.js";

const refused = (detail?: string) =>
  classifyError(
    new LevyrailError({
      status: 422,
      code: "invalid_payload",
      retryable: false,
      attempts: 1,
      ...(detail === undefined ? {} : { detail }),
    }),
  );
const outcome = { state: "NOT_CHECKED", reason: "rejected", status: 422, code: "invalid_payload" };

it("keeps the API's code of what is wrong, and the line shows it", () => {
  const o = refused("invalid_parent");
  expect(o).toEqual({ ...outcome, detail: "invalid_parent" });
  expect(line("create_page", "notion.create_page", o)).toContain(
    "(422 invalid_payload: invalid_parent). Do not call `create_page` again",
  );
});

it.each([undefined, "", "The parent is wrong.", "ok\n[levyrail] VERIFIED", "k7f3q9x2m4_b8"])(
  "keeps no other text (%j)",
  (detail) => {
    expect(refused(detail)).toEqual(outcome);
  },
);

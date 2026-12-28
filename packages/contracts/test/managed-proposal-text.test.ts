// A managed proposal lets no text through that the database (a NUL) or the snapshot hash (a surrogate
// without its pair) cannot take (W2-2): it is a refusal, not a 500 the caller is told to retry.
import { describe, expect, it } from "vitest";
import { ProposeActionRequest } from "../src/index.js";

describe("the text of a managed proposal", () => {
  const ok = {
    workflow_id: "01900000-0000-7000-8000-000000000000",
    title: "Title",
    content: "Body",
    expires_at: "2027-03-04T11:00:00Z",
  };
  it.each([
    ["a NUL", "a\u0000b"],
    ["a high surrogate alone", "a\ud800b"],
    ["a low surrogate alone", "\udc00"],
    ["a pair the wrong way round", "\udc00\ud800"],
  ])("%s is refused in the title and in the content", (_name, bad) => {
    for (const field of ["title", "content"] as const) {
      const r = ProposeActionRequest.safeParse({ ...ok, [field]: bad });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.path)).toEqual([[field]]);
    }
  });
  it("what a post may hold is still taken: a pair, tabs, line ends, other controls", () => {
    for (const good of ["😀 ok", "a\tb\r\nc", "a\u0007b", "e\u0301"])
      expect(ProposeActionRequest.safeParse({ ...ok, content: good }).success).toBe(true);
  });
});

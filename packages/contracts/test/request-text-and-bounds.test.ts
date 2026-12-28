// A request schema answers; it never throws, and it lets nothing through that the database or the
// hash cannot take (W2-1, W2-2). `safeParse` that throws is a 500 the caller is told to retry.
import { describe, expect, it } from "vitest";
import { ProposeActionRequest } from "../src/index.js";
import { PolicyDocument, PublishPolicyRequest, PutPolicyRequest } from "../src/api/index.js";

const doc = (estimated_cost: object) => ({
  schema: "levyrail.policy.v1",
  default: "DENY",
  rules: [
    { id: "a", effect: "DENY", when: { estimated_cost: { currency: "USD", ...estimated_cost } } },
  ],
});
const NOT_MICROS = ["x", "", " ", "1.5", "-1", "0x10", "01", "1e3", "1".repeat(31), "٣"];

describe("a cost bound that is no amount", () => {
  it.each(NOT_MICROS)(
    "%j is refused beside a good one, at its own path, on every route's body",
    (bad) => {
      for (const [bound, other] of [
        ["lte_micros", "gte_micros"],
        ["gte_micros", "lte_micros"],
      ] as const) {
        const document = doc({ [bound]: bad, [other]: "1" });
        const r = PolicyDocument.safeParse(document);
        expect(r.success).toBe(false);
        expect(r.error?.issues.map((i) => i.path.at(-1))).toContain(bound);
        expect(PublishPolicyRequest.safeParse({ document }).success).toBe(false);
        expect(PutPolicyRequest.safeParse({ if_version: null, document }).success).toBe(false);
      }
    },
  );

  it("two bad ones are refused, and two good ones are still compared", () => {
    expect(PolicyDocument.safeParse(doc({ lte_micros: "x", gte_micros: "y" })).success).toBe(false);
    expect(PolicyDocument.safeParse(doc({ lte_micros: "1", gte_micros: "2" })).success).toBe(false);
    expect(PolicyDocument.safeParse(doc({ lte_micros: "2", gte_micros: "2" })).success).toBe(true);
  });
});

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

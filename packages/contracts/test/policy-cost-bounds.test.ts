// W2-1: a cost bound that is not a number is a refusal of the document, never a thrown error (a
// thrown error became a 500 on the three policy routes). `safeParse` must return, for every shape.
import { describe, expect, it } from "vitest";
import { PolicyDocument } from "../src/api/policy.js";

const doc = (cost: Record<string, unknown>) => ({
  schema: "levyrail.policy.v1",
  default: "DENY",
  rules: [
    {
      id: "a",
      effect: "ALLOW",
      when: {
        action_type: ["wordpress.publish_post"],
        estimated_cost: { currency: "USD", ...cost },
      },
    },
  ],
});

describe("W2-1: a cost bound that is not a number is refused, not thrown", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["lte not a number, gte a number", { lte_micros: "x", gte_micros: "1" }],
    ["gte not a number, lte a number", { lte_micros: "1", gte_micros: "x" }],
    ["both not numbers", { lte_micros: "1e3", gte_micros: "-1" }],
    ["a decimal point", { lte_micros: "1.5", gte_micros: "1" }],
    ["spaces round a number", { lte_micros: " 5", gte_micros: "1" }],
    ["hex, which BigInt would read", { lte_micros: "0x10", gte_micros: "1" }],
    ["a number type, not a string", { lte_micros: 5, gte_micros: "1" }],
  ];
  it.each(bad)("%s: safeParse returns an error on the bound", (_, cost) => {
    let r: ReturnType<typeof PolicyDocument.safeParse> | undefined;
    expect(() => {
      r = PolicyDocument.safeParse(doc(cost));
    }).not.toThrow();
    expect(r?.success).toBe(false);
    const paths = r?.success === false ? r.error.issues.map((i) => i.path.join(".")) : [];
    expect(paths.some((p) => /estimated_cost\.(lte|gte)_micros$/.test(p))).toBe(true);
  });

  it("the window rule still holds for well-formed bounds", () => {
    expect(PolicyDocument.safeParse(doc({ lte_micros: "5", gte_micros: "1" })).success).toBe(true);
    const r = PolicyDocument.safeParse(doc({ lte_micros: "1", gte_micros: "5" }));
    expect(r.success).toBe(false);
    expect(r.success === false && r.error.issues[0]?.message).toBe(
      "gte_micros must not be above lte_micros",
    );
  });
});

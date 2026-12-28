// F14-15: a cost limit caps what an action may cost to run, not the amount it moves. The plain text
// of a policy with a cost limit says so once, in its summary, so nobody reads it as a cap on refunds
// or payments.
import { describe, expect, it } from "vitest";
import { type PolicyLine, PolicyDocument, describePolicy } from "../src/api/index.js";

const show = (line: PolicyLine) =>
  line.map((p) => (p.kind === "code" ? `\`${p.value}\`` : p.value)).join("");
const HTTP = { action_type: ["http.request"] };
const linesOf = (rules: { effect: string; when: Record<string, unknown> }[]) => {
  const t = describePolicy(
    PolicyDocument.parse({
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: rules.map((r, i) => ({ id: `r${i}`, ...r })),
    }),
  );
  if (t.kind !== "policy") throw new Error("expected a policy");
  return [show(t.summary), ...t.rules.flatMap((r) => [show(r.sentence), ...r.notes.map(show)])];
};
const COST = { estimated_cost: { currency: "USD", lte_micros: "5000000" } };

const NOT_THE_AMOUNT =
  "A cost limit caps what an action may cost to run, not the amount it moves. A refund of any " +
  "size passes it. For stablecoin payments, set the limits of the wallet.";

describe("F14-15: a cost limit is not a limit on the amount an action moves", () => {
  it.each(["ALLOW", "DENY", "REQUIRE_APPROVAL"])(
    "a %s rule with a cost limit: the summary says so",
    (e) => {
      const [summary, ...rest] = linesOf([{ effect: e, when: { ...HTTP, ...COST } }]);
      expect(summary?.endsWith(` ${NOT_THE_AMOUNT}`)).toBe(true);
      expect(rest.join("\n")).not.toContain(NOT_THE_AMOUNT);
    },
  );

  it("said once for two rules with a cost limit", () => {
    const all = linesOf([
      { effect: "ALLOW", when: { ...HTTP, ...COST } },
      { effect: "DENY", when: COST },
    ]).join("\n");
    expect(all.split(NOT_THE_AMOUNT)).toHaveLength(2);
  });

  it("a policy without a cost limit does not say it", () => {
    const all = linesOf([{ effect: "ALLOW", when: { action_type: ["shopify.refund_order"] } }]);
    expect(all.join("\n")).not.toContain(NOT_THE_AMOUNT);
  });
});

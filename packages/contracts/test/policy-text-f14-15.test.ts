// F14-15: a cost limit caps what an action may cost to run, not the amount it moves. The plain text
// of a rule with a cost limit says so, once, so nobody reads it as a cap on refunds or payments.
import { describe, expect, it } from "vitest";
import { type PolicyLine, PolicyDocument, describePolicy } from "../src/api/index.js";

const show = (line: PolicyLine) =>
  line.map((p) => (p.kind === "code" ? `\`${p.value}\`` : p.value)).join("");
const linesOf = (when: Record<string, unknown>, effect = "ALLOW") => {
  const t = describePolicy(
    PolicyDocument.parse({
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [{ id: "p", effect, when }],
    }),
  );
  if (t.kind !== "policy") throw new Error("expected a policy");
  const [r] = t.rules;
  return r === undefined ? [] : [show(r.sentence), ...r.notes.map(show)];
};

const NOT_THE_AMOUNT =
  "A cost limit caps what an action may cost to run, not the amount it moves. A refund of any " +
  "size passes it. For stablecoin payments, set the limits of the wallet.";

describe("F14-15: a cost limit is not a limit on the amount an action moves", () => {
  it.each(["ALLOW", "DENY", "REQUIRE_APPROVAL"])("a %s rule with a cost limit says so once", (e) => {
    const lines = linesOf({ estimated_cost: { currency: "USD", lte_micros: "5000000" } }, e);
    expect(lines.filter((l) => l === NOT_THE_AMOUNT)).toHaveLength(1);
  });

  it("a rule without a cost limit does not", () => {
    expect(linesOf({ action_type: ["shopify.refund_order"] })).not.toContain(NOT_THE_AMOUNT);
  });
});

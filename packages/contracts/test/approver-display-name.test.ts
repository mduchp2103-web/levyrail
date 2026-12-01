// LEV-014, issue #441 (C1's part): the approver of a decision may have no name, as in the public
// receipt (`ActionReceiptV1.approver.display_name` is `string | null`). Narrowing a nullable to a
// string is possible after `api-v1-freeze`, the reverse is a breaking change, so it is widened
// before the tag. A name that exists is still a string.
import { describe, expect, it } from "vitest";
import { ActionReceipt, DecisionResponse } from "../src/index.js";

const HASH = "a".repeat(64);
const USER = "01900000-0000-7000-8000-000000000001";
const decision = (display_name: unknown) => ({
  action_id: "01900000-0000-7000-8000-000000000002",
  decision: "approve",
  snapshot_hash: HASH,
  approver: { user_id: USER, display_name },
  decided_at: "2027-03-04T10:00:00Z",
});

describe("the approver's name in a decision answer", () => {
  it("is a string or null, never anything else", () => {
    expect(DecisionResponse.safeParse(decision("Ana")).success).toBe(true);
    expect(DecisionResponse.safeParse(decision(null)).success).toBe(true);
    for (const bad of [undefined, 7, {}, []])
      expect(DecisionResponse.safeParse(decision(bad)).success).toBe(false);
  });

  it("is the same in the approval of the legacy receipt shape", () => {
    // The approval block is nullable as a whole and strict inside: find it from the schema.
    const shape = ActionReceipt.shape.authorization.shape.approval;
    const approval = (display_name: unknown) => ({
      decision: "approve",
      snapshot_hash: HASH,
      approver: { user_id: USER, display_name },
      decided_at: "2027-03-04T10:00:00Z",
    });
    expect(shape.safeParse(approval("Ana")).success).toBe(true);
    expect(shape.safeParse(approval(null)).success).toBe(true);
    expect(shape.safeParse(approval(7)).success).toBe(false);
    expect(shape.safeParse(null).success).toBe(true);
  });
});

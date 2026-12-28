// The agent's own refund that has neither gone through nor ended without money is not settled yet:
// `unknown` / `pending`, never a mismatch and never a pass. One that ended without money is a mismatch.
import { describe, expect, it } from "vitest";
import { judgeRefunds, type Candidate } from "../src/judge.js";

const TOKEN = "2026-12-05T10:00:00.000Z";

describe.each([
  { provider: "stripe", success: "succeeded", waits: "requires_action", ended: ["failed", "canceled"] }, // prettier-ignore
  { provider: "shopify", success: "success", waits: "awaiting_response", ended: ["failure", "error"] }, // prettier-ignore
])("$provider: the status of the refund that the agent named", (p) => {
  const judge = (status: string, reported: string | null = "r-1") => {
    const o: Candidate = {
      id: "r-1",
      parent: "p-1",
      amount_minor: "5000",
      currency: "USD",
      status,
      created_at: "2026-12-05T10:00:30.000Z",
    };
    const want = { provider: p.provider, parent: "p-1", amount_minor: "5000", currency: "USD", success: p.success }; // prettier-ignore
    return judgeRefunds(want, {
      result: "ok",
      objects: [o],
      truncated: false,
      context: { token_issued_at: TOKEN, reported_object_id: reported },
    });
  };

  it("passes when it went through", () => {
    expect(judge(p.success).result).toBe("pass");
  });

  it.each(["pending", p.waits, "a_word_we_do_not_know", ""])("%j is not settled", (status) => {
    expect(judge(status)).toMatchObject({
      result: "unknown",
      evidence: { error: "pending", failed: null, object_id: "r-1", object_status: status },
    });
    expect(judge(status, null).result).toBe("unknown");
  });

  it.each(p.ended)("%s is a mismatch", (status) => {
    expect(judge(status)).toMatchObject({ result: "fail", evidence: { failed: "status" } });
  });
});

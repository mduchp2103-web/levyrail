// `propose_action` tells an agent which declared check can verify an `http.request` (ADR-006 §7.2):
// one on the action's own host name that names content. Each claim is held to the API's own rule.
import { describe, expect, it } from "vitest";
import {
  httpCheckIneligible,
  httpRequestAdapter,
} from "../../actions-core/src/adapters/http-request.js";
import { ACTION_SNAPSHOT_SCHEMA } from "../../actions-core/src/snapshot.js";
import { TOOL_INPUTS } from "../src/index.js";

const text = TOOL_INPUTS.propose_action.fields.payload.description;
const sha = "a".repeat(64);

/** What the API makes of a check: taken as sent, then why it cannot verify, and what is run. */
const judged = (url: string, expected: Record<string, unknown>) => {
  const payload = {
    method: "POST",
    url: "https://example.com/v1/orders",
    summary: "Order 1",
    verification: { check: "http_check", url, expect: { status: 200, ...expected } },
  };
  const prepared = httpRequestAdapter.prepare(payload);
  const snapshot = { schema: ACTION_SNAPSHOT_SCHEMA, ...prepared } as unknown as Parameters<
    typeof httpCheckIneligible
  >[0];
  return {
    why: httpCheckIneligible(snapshot),
    run: httpRequestAdapter.verification_plan(snapshot).map((c) => c.check),
  };
};
const RUNS = { why: null, run: ["http_check"] };

describe("what propose_action says of a check that can verify", () => {
  it("asks for the host name of the action's own url", () => {
    expect(text).toContain(
      "The result can be verified only by a check whose `url` has exactly the host name of the action's `url`",
    );
    expect(text).toContain("(www.example.com is not example.com)");
    const content = { body_contains: "Order 1" };
    expect(judged("https://example.com/orders/1", content)).toEqual(RUNS);
    for (const other of ["https://www.example.com/orders/1", "https://other.example/orders/1"])
      expect(judged(other, content), other).toEqual({ why: "check_not_on_target", run: [] });
  });

  it("asks for named content, by either field", () => {
    expect(text).toContain(
      "and whose `expect` has `body_contains` (text that is there only after the action) or " +
        "`body_sha256` (of the page Levyrail reads, not of the body you send)",
    );
    const own = "https://example.com/orders/1";
    expect(judged(own, { body_contains: "Order 1" })).toEqual(RUNS);
    expect(judged(own, { body_sha256: sha })).toEqual(RUNS);
    expect(judged(own, {})).toEqual({ why: "check_status_only", run: [] });
  });

  it("says that any other check is accepted but never run", () => {
    expect(text).toContain("any other check is accepted but never run");
    expect(judged("https://other.example/x", {}).run).toEqual([]);
  });
});

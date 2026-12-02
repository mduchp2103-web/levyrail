// C2's confirmation of the dashboard shapes (#278, 2/12 ~02:25 UTC): one place where the document
// said more than the server does (the 503 of verifyMagicLink stays in the default answer) (the third, a superfluous 401 of DELETE /v1/session, is harmless and stays). Settled before the freeze (spec §1.9: a status
// code cannot be added to or removed from an operation after it).
import { describe, expect, it } from "vitest";
import { loadDoc, operations } from "./doc.js";

const ops = operations(loadDoc(), { legacy: false });
type Obj = Record<string, unknown>;
const answers = (id: string): Record<string, Obj> =>
  ops.find((o) => o.op.operationId === id)?.op.responses ?? {};

describe("the dashboard shapes C2 confirmed", () => {
  it("verifyMagicLink keeps its 503 in the default answer (`Retry-After` is not promised on every path)", () => {
    // The route sends `Retry-After` on two of its three 503 and not after a failure that follows the
    // commit (`retryable: false`); a named 503 would promise it (C4 on #583, S1), so the open default
    // of the document, which already says `503 service_unavailable`, stays the whole statement.
    expect(Object.keys(answers("verifyMagicLink"))).not.toContain("503");
    expect(String(answers("verifyMagicLink").default?.description)).toContain(
      "service_unavailable",
    );
  });

  it("getUsage's 403 names only what the route answers", () => {
    const text = String(answers("getUsage")["403"]?.description);
    expect(text).toContain("forbidden_scope");
    expect(text).toContain("account_locked");
    expect(text).not.toContain("wrong_principal_kind");
  });
});

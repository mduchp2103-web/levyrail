// C2's confirmation of the dashboard shapes (#278, 2/12 ~02:25 UTC): two places where the
// document said less than the server does (the third, a superfluous 401 of DELETE /v1/session, is harmless and stays). Settled before the freeze (spec §1.9: a status
// code cannot be added to or removed from an operation after it).
import { describe, expect, it } from "vitest";
import { loadDoc, operations } from "./doc.js";

const ops = operations(loadDoc(), { legacy: false });
type Obj = Record<string, unknown>;
const answers = (id: string): Record<string, Obj> =>
  ops.find((o) => o.op.operationId === id)?.op.responses ?? {};

describe("the dashboard shapes C2 confirmed", () => {
  it("verifyMagicLink names its 503, always with a Retry-After (the server sends 5 seconds)", () => {
    const busy = answers("verifyMagicLink")["503"];
    expect(String(busy?.description)).toContain("service_unavailable");
    const header = (busy?.headers as Record<string, Obj> | undefined)?.["Retry-After"];
    expect(header?.required).toBe(true);
  });

  it("getUsage's 403 names only what the route answers", () => {
    const text = String(answers("getUsage")["403"]?.description);
    expect(text).toContain("forbidden_scope");
    expect(text).toContain("account_locked");
    expect(text).not.toContain("wrong_principal_kind");
  });
});

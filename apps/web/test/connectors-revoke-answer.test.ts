// The answer of `DELETE /v1/connectors/accounts/{id}` is `RevokedConnectorAccount` (ADR-037 §2,
// spec §6.6a): the six fields of the account and `withdrawn_public_links`, a whole number of 0 or
// more (0 without the query). The dashboard reads exactly that; the list keeps the six (C8 and C4
// on #2166). Two workspaces: the account of org A and of org B, each read on its own.
import { describe, expect, it } from "vitest";
import { ApiProblem, createApiClient } from "../src/api.js";
import { createConnectorsApi, readAccountList } from "../src/connectors.js";

const A1 = "00000000-0000-4000-8000-0000000000a1";
const B1 = "00000000-0000-4000-8000-0000000000b1";

const revoked = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  provider: "notion",
  label: "Notion workspace",
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: "2026-12-03T10:00:00Z",
  withdrawn_public_links: 0,
  ...over,
});
function api(body: unknown) {
  const client = createApiClient(
    () =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    () => "__Host-levyrail_csrf=c",
  );
  return createConnectorsApi(client);
}
/** The six fields of the account, without the count (what the list carries). */
const sixOf = (id: string, over: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = revoked(id, over);
  delete row["withdrawn_public_links"];
  return row;
};
const code = async (p: Promise<unknown>) => {
  const err: unknown = await p.then(
    () => null,
    (e: unknown) => e,
  );
  return err instanceof ApiProblem ? err.problem.code : String(err);
};

describe("the revoke answer, as the route sends it", () => {
  it.each([
    ["org A, nothing withdrawn", A1, 0],
    ["org B, three withdrawn", B1, 3],
  ])("%s: read, with its count", async (_, id, n) => {
    const row = revoked(id, { withdrawn_public_links: n });
    const answer = await api(row).revokeConnectorAccount(id);
    expect(answer).toEqual(row);
    expect(answer).toMatchObject({ id, withdrawn_public_links: n });
  });

  it.each([
    ["the old six fields only", sixOf(A1)],
    ["a negative count", revoked(A1, { withdrawn_public_links: -1 })],
    ["a fractional count", revoked(A1, { withdrawn_public_links: 1.5 })],
    ["a count that is a string", revoked(A1, { withdrawn_public_links: "2" })],
    ["an extra key", { ...revoked(A1), org_id: "x" }],
    ["another account's id", revoked(B1)],
    ["the account still live", revoked(A1, { revoked_at: null })],
  ])("refuses %s (invalid_response)", async (_, body) => {
    expect(await code(api(body).revokeConnectorAccount(A1))).toBe("invalid_response");
  });

  it("the list keeps the six fields: a row with the count is refused there", () => {
    const six = sixOf(A1, { revoked_at: null });
    expect(readAccountList({ data: [six], more: false }).data).toHaveLength(1);
    expect(() =>
      readAccountList({ data: [revoked(A1, { revoked_at: null })], more: false }),
    ).toThrow();
  });
});

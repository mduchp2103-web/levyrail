// The report row's public id (ADR-031 §2.2; docs/api-spec-v1.md §4.12, `planned`): the action's
// public id when it is public at the report's snapshot, else `null`. Until the route reads it the
// key is absent, never `null` in its place. Every negative case changes one part of a valid row.
import { describe, expect, it } from "vitest";
import { ReportRow } from "../../packages/contracts/src/api/index.js";

const row = {
  action_id: "01900000-0000-7000-8000-000000000000",
  created_at: "2026-12-10T10:00:00.000Z",
  type: "notion.update_page",
  target: "api.notion.com",
  agent_name: "content-bot",
  policy_decision: "ALLOW",
  approval: null,
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: { state: "not_applicable", amount: null },
};
const ok = (v: unknown): boolean => ReportRow.safeParse(v).success;
const ID = "AAAAAAAAAAAAAAAAAAAAAg";

describe("GET /v1/report row: public_id", () => {
  it("is accepted absent, null, or a 22-character public id", () => {
    expect(ok(row)).toBe(true);
    expect(ok({ ...row, public_id: null })).toBe(true);
    expect(ok({ ...row, public_id: ID })).toBe(true);
    expect(ok({ ...row, public_id: "abcdefghijklmnopqrst_w" })).toBe(true);
  });

  it("refuses anything that is not a public id", () => {
    expect(ok({ ...row, public_id: "" })).toBe(false);
    expect(ok({ ...row, public_id: ID.slice(0, 21) })).toBe(false);
    expect(ok({ ...row, public_id: `${ID}A` })).toBe(false);
    // The last character carries 2 bits only: B is not one of A, Q, g, w.
    expect(ok({ ...row, public_id: `${ID.slice(0, 21)}B` })).toBe(false);
    expect(ok({ ...row, public_id: `${ID.slice(0, 20)}=g` })).toBe(false);
    expect(ok({ ...row, public_id: row.action_id })).toBe(false);
    expect(ok({ ...row, public_id: 1 })).toBe(false);
  });

  it("is in the OpenAPI document as an optional nullable string with the same pattern", async () => {
    const doc = (await import("../../apps/api/openapi.json", { with: { type: "json" } }))
      .default as unknown as {
      components: {
        schemas: Record<
          string,
          {
            properties: {
              rows: { items: { properties: Record<string, unknown>; required?: string[] } };
            };
          }
        >;
      };
    };
    const s = doc.components.schemas.MonthlyReport?.properties.rows.items;
    expect(s).toBeDefined();
    expect(s?.required ?? []).not.toContain("public_id");
    expect(JSON.stringify(s?.properties.public_id)).toContain("^[A-Za-z0-9_-]{21}[AQgw]$");
  });
});

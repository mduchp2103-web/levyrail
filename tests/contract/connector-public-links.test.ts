// ADR-037 §2 (spec §6.6a): revoking a connector account can withdraw, as well, the public links that
// rest on it, off by default and owner or admin only; the dashboard shows their number first.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as api from "../../packages/contracts/src/api/index.js";

const ID = "01900000-0000-7000-8000-0000000000b1";
const account = {
  id: ID,
  provider: "notion",
  label: "Notion",
  host: null,
  created_at: "2026-12-23T12:00:00.000Z",
  revoked_at: "2026-12-23T13:00:00.000Z",
};
const doc = JSON.parse(
  readFileSync(new URL("../../apps/api/openapi.json", import.meta.url), "utf8"),
) as { paths: Record<string, Record<string, Record<string, unknown>>> };

describe("withdraw on revoke (ADR-037 §2)", () => {
  it("takes withdraw_public_links as true or false only, and no other query field", () => {
    for (const q of [{}, { withdraw_public_links: "true" }, { withdraw_public_links: "false" }])
      expect(api.RevokeConnectorAccountQuery.safeParse(q).success).toBe(true);
    for (const q of [
      { withdraw_public_links: "1" },
      { withdraw_public_links: "TRUE" },
      { withdraw_public_links: "true", org_id: ID },
    ])
      expect(api.RevokeConnectorAccountQuery.safeParse(q).success).toBe(false);
  });

  it("answers the account and the number withdrawn, never a negative or fractional one", () => {
    expect(api.RevokedConnectorAccount.parse(account)).toEqual(account);
    expect(
      api.RevokedConnectorAccount.parse({ ...account, withdrawn_public_links: 2 }),
    ).toMatchObject({ withdrawn_public_links: 2 });
    for (const n of [-1, 1.5, "2", Number.MAX_SAFE_INTEGER + 2])
      expect(
        api.RevokedConnectorAccount.safeParse({ ...account, withdrawn_public_links: n }).success,
      ).toBe(false);
    expect(api.RevokedConnectorAccount.safeParse({ ...account, extra: 1 }).success).toBe(false);
  });

  it("counts the links of one account, strictly", () => {
    expect(api.ConnectorAccountPublicLinks.parse({ account_id: ID, count: 0 })).toEqual({
      account_id: ID,
      count: 0,
    });
    for (const b of [
      { account_id: ID },
      { account_id: ID, count: -1 },
      { account_id: ID, count: 1, org_id: ID },
    ])
      expect(api.ConnectorAccountPublicLinks.safeParse(b).success).toBe(false);
  });

  it("is in the OpenAPI document: the count planned for the dashboard and the revoke's query", () => {
    const count = doc.paths["/v1/connectors/accounts/{id}/public-links"]?.get;
    expect(count?.["x-levyrail-status"]).toBe("implemented");
    expect(count?.["x-levyrail-audience"]).toBe("dashboard");
    const revoke = doc.paths["/v1/connectors/accounts/{id}"]?.delete;
    const params = (revoke?.parameters ?? []) as { name?: string; in?: string }[];
    expect(params.some((p) => p.name === "withdraw_public_links" && p.in === "query")).toBe(true);
  });
});

describe("who reads the count (ADR-017 §2.2; maintainer approval 8014733057 point 3)", () => {
  const text = (p: string) =>
    readFileSync(new URL(p, import.meta.url), "utf8").replace(/\s+/g, " ");
  it("lists it under admin in ADR-017, beside the revoke, and the spec says admin, not owner", () => {
    const adr = text("../../docs/adr/ADR-017-teams-and-roles.md");
    const admin = adr.slice(adr.indexOf("| `admin` |"), adr.indexOf("| `owner` |"));
    expect(admin).toContain("`DELETE /v1/connectors/accounts/:id`");
    expect(admin).toContain("`GET /v1/connectors/accounts/:id/public-links`");
    const spec = text("../../docs/api-spec-v1.md");
    const s66a = spec.slice(spec.indexOf("### 6.6a "), spec.indexOf("### 6.6b "));
    expect(s66a).toContain("**`GET …/public-links`** needs `admin` (ADR-017 §2.2)");
    expect(s66a).not.toContain("needs maintainer approval");
  });
});

// The scope `verifications:write` (ADR-032 §3.2, #1915, migration 0156): the database knows it, and
// an agent's key and a person's key may both hold it. Tenants A and B, each with a user and an agent.
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  API_KEY_SCOPES,
  type ApiKeyScope,
  type Db,
  PERSON_ONLY_SCOPES,
  actionAgents,
  createApiKey,
  users,
  verifyApiKey,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const PEPPER = "p".repeat(32);
const SCOPE = "verifications:write" as const satisfies ApiKeyScope;

describePg("the verifications:write scope of ADR-032", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", { org: string; user: string; agent: string }>;

  const tenant = async (name: string) => {
    const org = await createOrg(pgx.admin, name);
    const [u] = await pgx.admin
      .insert(users)
      .values({ orgId: org, displayName: `${name} one` })
      .returning({ id: users.id });
    const [a] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: org, name: "checker" })
      .returning({ id: actionAgents.id });
    return { org, user: u?.id ?? "", agent: a?.id ?? "" };
  };
  const make = (
    k: "A" | "B",
    scopes: readonly ApiKeyScope[],
    principal: { agentId?: string; userId?: string },
  ) =>
    withOrg(app, ten[k].org, (tx) =>
      createApiKey(tx, ten[k].org, scopes, { pepper: PEPPER, ...principal }),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ten.A = await tenant("A");
    ten.B = await tenant("B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the code lists it as a scope a key can be made with, and not as a person-only one", () => {
    expect(API_KEY_SCOPES).toContain(SCOPE);
    expect(PERSON_ONLY_SCOPES as readonly string[]).not.toContain(SCOPE);
  });

  it("an agent's key and a person's key of each org hold it, alone or among others, and verify with it", async () => {
    for (const k of ["A", "B"] as const) {
      for (const principal of [{ agentId: ten[k].agent }, { userId: ten[k].user }]) {
        for (const scopes of [[SCOPE], ["actions:write", SCOPE]] as ApiKeyScope[][]) {
          const key = await make(k, scopes, principal);
          const v = await verifyApiKey(app, key.key, { pepper: PEPPER });
          expect([v.orgId, [...v.scopes].sort()]).toEqual([ten[k].org, [...scopes].sort()]);
        }
      }
    }
  });

  it("the check still refuses a scope it does not know beside the new one, in either org", async () => {
    for (const k of ["A", "B"] as const)
      for (const principal of [{ agentId: ten[k].agent }, { userId: ten[k].user }])
        await expectDbError(
          make(k, [SCOPE, "verifications:read" as ApiKeyScope], principal),
          /api_keys_scopes_known/,
        );
  });

  it("a key made before 0156 with the old scopes stays valid and usable", async () => {
    for (const k of ["A", "B"] as const) {
      const old = await make(k, ["actions:read", "receipts:read"], { agentId: ten[k].agent });
      const v = await verifyApiKey(app, old.key, { pepper: PEPPER });
      expect([v.orgId, [...v.scopes].sort()]).toEqual([
        ten[k].org,
        ["actions:read", "receipts:read"],
      ]);
    }
  });
});

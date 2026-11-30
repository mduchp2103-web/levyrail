// The scopes `policies:write` and `kill_switch:write` (ADR-008 §2.1, §2.5, §4; LEV-012 spec
// §4.3): the database knows them, and only a key that belongs to a person may hold them.
// Tenants A and B, each with a user and an agent.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  API_KEY_SCOPES,
  type ApiKeyScope,
  type Db,
  PERSON_ONLY_SCOPES,
  actionAgents,
  apiKeys,
  createApiKey,
  users,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const PEPPER = "p".repeat(32);
const NEW = ["policies:write", "kill_switch:write"] as const satisfies readonly ApiKeyScope[];

describePg("person-only API key scopes of ADR-008", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", { org: string; user: string; agent: string }>;

  const tenant = async (name: string) => {
    const org = await createOrg(pgx.admin, name, "seller", null);
    const [u] = await pgx.admin
      .insert(users)
      .values({ orgId: org, displayName: `${name} one` })
      .returning({ id: users.id });
    const [a] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: org, name: "writer" })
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
  const count = async (org: string) =>
    (await pgx.admin.select().from(apiKeys).where(eq(apiKeys.orgId, org))).length;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ten.A = await tenant("A");
    ten.B = await tenant("B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the code lists both scopes, and the person-only set is exactly the three of the ADRs", () => {
    for (const s of NEW) expect(API_KEY_SCOPES).toContain(s);
    expect([...PERSON_ONLY_SCOPES].sort()).toEqual(
      ["approvals:decide", "kill_switch:write", "policies:write"].sort(),
    );
  });

  it("an agent key, or a key with no principal, cannot hold either scope — alone or among others", async () => {
    for (const k of ["A", "B"] as const) {
      for (const s of NEW) {
        for (const scopes of [[s], ["actions:write", s], ["actions:read", s, "receipts:read"]]) {
          await expectDbError(
            make(k, scopes as ApiKeyScope[], { agentId: ten[k].agent }),
            /api_keys_person_scopes_need_user/,
          );
          await expectDbError(
            make(k, scopes as ApiKeyScope[], {}),
            /api_keys_person_scopes_need_user/,
          );
        }
      }
      expect(await count(ten[k].org)).toBe(0);
    }
  });

  it("the owner role is held to the same rule (a script cannot mint an agent key with them)", async () => {
    for (const s of NEW) {
      await expectDbError(
        createApiKey(pgx.admin, ten.A.org, [s], { pepper: PEPPER, agentId: ten.A.agent }),
        /api_keys_person_scopes_need_user/,
      );
    }
    expect(await count(ten.A.org)).toBe(0);
  });

  it("a person's key holds them, in each tenant, and the stored scopes are what was asked", async () => {
    for (const k of ["A", "B"] as const) {
      const one = await make(k, ["policies:write"], { userId: ten[k].user });
      const all = await make(k, ["kill_switch:write", "policies:write", "approvals:decide"], {
        userId: ten[k].user,
      });
      const rows = await pgx.admin.select().from(apiKeys).where(eq(apiKeys.orgId, ten[k].org));
      expect(rows.map((r) => [r.id, r.userId, [...r.scopes].sort()]).sort()).toEqual(
        [
          [one.id, ten[k].user, ["policies:write"]],
          [all.id, ten[k].user, ["approvals:decide", "kill_switch:write", "policies:write"]],
        ].sort(),
      );
    }
  });

  it("another tenant's user cannot be the person of the key", async () => {
    const before = await count(ten.A.org);
    await expect(make("A", ["policies:write"], { userId: ten.B.user })).rejects.toThrow();
    await expect(make("A", ["kill_switch:write"], { userId: ten.B.user })).rejects.toThrow();
    expect(await count(ten.A.org)).toBe(before);
  });

  it("what was true before stays true: unknown scopes and an agent's approvals:decide are refused", async () => {
    await expectDbError(
      make("A", ["policies:read" as ApiKeyScope], { userId: ten.A.user }),
      /api_keys_scopes_known/,
    );
    await expectDbError(
      make("A", ["kill_switch:read" as ApiKeyScope], { userId: ten.A.user }),
      /api_keys_scopes_known/,
    );
    await expectDbError(
      make("B", ["approvals:decide"], { agentId: ten.B.agent }),
      /api_keys_decide_needs_user/,
    );
  });
});

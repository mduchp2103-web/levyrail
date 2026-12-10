// REAL POSTGRES: migration 0094 and the db package's side of the sandbox key (ADR-014 §2.1, §2.3)
// under role levyrail_app. Two tenants A and B, each with its own site, one agent with a real
// and a sandbox key made by createApiKey, and a user.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ApiKeyError,
  type CreatedApiKey,
  type Db,
  apiKeys,
  createApiKey,
  revokeApiKey,
  verifyApiKey,
  withOrg,
} from "../src/index.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const PEPPER = "p".repeat(32);
type K = "A" | "B";
type Kind = "real" | "sandbox";

describePg("the sandbox key as the db package reads it (0094, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { keys: Record<Kind, CreatedApiKey> }>;

  const make = (org: string, o: { agentId?: string; userId?: string; sandbox?: boolean }) =>
    withOrg(app, org, (tx) =>
      createApiKey(tx, org, [o.userId === undefined ? "actions:write" : "approvals:decide"], {
        pepper: PEPPER,
        ...o,
      }),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
      ten[k] = {
        ...t,
        keys: {
          real: await make(org, { agentId: t.agent }),
          sandbox: await make(org, { agentId: t.agent, sandbox: true }),
        },
      };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("createApiKey makes a sandbox key for an agent only, and says which kind it made", async () => {
    for (const k of ["A", "B"] as const) {
      expect(ten[k].keys.sandbox.sandbox).toBe(true);
      expect(ten[k].keys.real.sandbox).toBe(false);
      const rows = await pgx.admin
        .select({ id: apiKeys.id, sandbox: apiKeys.sandbox })
        .from(apiKeys)
        .where(eq(apiKeys.orgId, ten[k].org));
      expect(new Map(rows.map((r) => [r.id, r.sandbox]))).toEqual(
        new Map([
          [ten[k].keys.real.id, false],
          [ten[k].keys.sandbox.id, true],
        ]),
      );
    }
    // A person's key is never a sandbox key: refused before anything is written.
    const before = await pgx.admin.select({ id: apiKeys.id }).from(apiKeys);
    await expect(make(ten.A.org, { userId: ten.A.user, sandbox: true })).rejects.toThrow(
      new RangeError("a sandbox key is an agent key"),
    );
    await expect(make(ten.A.org, { sandbox: true })).rejects.toThrow(RangeError);
    expect(await pgx.admin.select({ id: apiKeys.id }).from(apiKeys)).toHaveLength(before.length);
    // `sandbox: false` is a real key.
    expect((await make(ten.B.org, { agentId: ten.B.agent, sandbox: false })).sandbox).toBe(false);
  });

  it("verifyApiKey reads the kind with the key: `sandbox: true` for a sandbox key, absent otherwise", async () => {
    for (const k of ["A", "B"] as const) {
      const s = await verifyApiKey(app, ten[k].keys.sandbox.key, { pepper: PEPPER });
      expect(s).toEqual({
        orgId: ten[k].org,
        keyId: ten[k].keys.sandbox.id,
        scopes: ["actions:write"],
        agentId: ten[k].agent,
        sandbox: true,
      });
      const r = await verifyApiKey(app, ten[k].keys.real.key, { pepper: PEPPER });
      expect(r).not.toHaveProperty("sandbox");
      expect(r).toEqual({
        orgId: ten[k].org,
        keyId: ten[k].keys.real.id,
        scopes: ["actions:write"],
        agentId: ten[k].agent,
      });
    }
    const human = await make(ten.A.org, { userId: ten.A.user });
    expect(await verifyApiKey(app, human.key, { pepper: PEPPER })).not.toHaveProperty("sandbox");
  });

  it("find_api_key answers `sandbox` as a boolean and keeps its rights (definer, pinned path, app only)", async () => {
    const found = await queryRows<Record<string, unknown>>(
      app,
      sql`select * from find_api_key(${ten.B.keys.sandbox.prefix})`,
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.sandbox).toBe(true);
    expect(found[0]?.id).toBe(ten.B.keys.sandbox.id);
    const real = await queryRows<{ sandbox: unknown }>(
      app,
      sql`select sandbox from find_api_key(${ten.A.keys.real.prefix})`,
    );
    expect(real).toEqual([{ sandbox: false }]);
    const fns = await queryRows<{ secdef: boolean; config: string[] | null; grantees: string[] }>(
      pgx.admin,
      sql`select p.prosecdef as secdef, p.proconfig as config,
                 array(select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end
                       from aclexplode(p.proacl) a
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as grantees
          from pg_proc p
          where p.pronamespace = 'public'::regnamespace and p.proname = 'find_api_key'`,
    );
    expect(fns).toEqual([
      {
        secdef: true,
        config: ["search_path=pg_catalog, public, pg_temp"],
        grantees: ["levyrail_app"],
      },
    ]);
  });

  it("find_api_key says false for a real agent key and for a person's key, in both tenants", async () => {
    for (const k of ["A", "B"] as const) {
      const human = await make(ten[k].org, { userId: ten[k].user });
      for (const [key, want] of [
        [ten[k].keys.sandbox, true],
        [ten[k].keys.real, false],
        [human, false],
      ] as const) {
        const rows = await queryRows<{ id: string; org_id: string; sandbox: unknown }>(
          app,
          sql`select id, org_id, sandbox from find_api_key(${key.prefix})`,
        );
        expect(rows).toEqual([{ id: key.id, org_id: ten[k].org, sandbox: want }]);
      }
    }
  });

  it("a revoked or locked sandbox key fails exactly as a real one does", async () => {
    const reason = async (key: string) => {
      try {
        await verifyApiKey(app, key, { pepper: PEPPER });
      } catch (e) {
        return e instanceof ApiKeyError ? e.reason : `other: ${String(e)}`;
      }
      return "accepted";
    };
    // Revoked, in A: both kinds are refused with the same reason; B's keys still pass.
    const pair = {
      real: await make(ten.A.org, { agentId: ten.A.agent }),
      sandbox: await make(ten.A.org, { agentId: ten.A.agent, sandbox: true }),
    };
    for (const kind of ["real", "sandbox"] as const) {
      expect(await reason(pair[kind].key)).toBe("accepted");
      await withOrg(app, ten.A.org, (tx) => revokeApiKey(tx, pair[kind].id));
      expect(await reason(pair[kind].key)).toBe("revoked");
      expect(await reason(ten.B.keys[kind].key)).toBe("accepted");
    }
    // Locked, B's org: both kinds say `locked`, the sandbox key still says its kind; A's do not.
    await queryRows(
      pgx.admin,
      sql`select id from lock_account(${ten.B.org}::uuid, 'ops:on-call', 'review 1')`,
    );
    try {
      const s = await verifyApiKey(app, ten.B.keys.sandbox.key, { pepper: PEPPER });
      const r = await verifyApiKey(app, ten.B.keys.real.key, { pepper: PEPPER });
      expect([s.locked, s.sandbox]).toEqual([true, true]);
      expect(r.locked).toBe(true);
      expect(r).not.toHaveProperty("sandbox");
      for (const kind of ["real", "sandbox"] as const)
        expect(
          await verifyApiKey(app, ten.A.keys[kind].key, { pepper: PEPPER }),
        ).not.toHaveProperty("locked");
    } finally {
      await queryRows(
        pgx.admin,
        sql`select id from unlock_account(${ten.B.org}::uuid, 'ops:on-call', 'review 1')`,
      );
    }
    expect(await verifyApiKey(app, ten.B.keys.sandbox.key, { pepper: PEPPER })).not.toHaveProperty(
      "locked",
    );
  });
});

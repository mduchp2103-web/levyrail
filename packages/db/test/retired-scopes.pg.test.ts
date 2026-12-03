// REAL POSTGRES: migration 0047 (LEV-005a, issue #207). The five tax-era scopes cannot be put on
// a new key; a key written before keeps its row, can be read (without the retired scopes) and
// can be revoked. Tenants A and B.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  API_KEY_SCOPES,
  type ApiKeyScope,
  type Db,
  RETIRED_API_KEY_SCOPES,
  createApiKey,
  revokeApiKey,
  verifyApiKey,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const pepper = "p".repeat(32);
const RETIRED = /api_keys: a new key cannot carry a retired scope/;

describePg("retired tax-era API key scopes (0047, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", string>;
  const make = (k: "A" | "B", scopes: readonly string[]) =>
    withOrg(app, ten[k], (tx) =>
      createApiKey(tx, ten[k], scopes as readonly ApiKeyScope[], { pepper }),
    );
  const keys = async (k: "A" | "B") =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from api_keys where org_id = ${ten[k]}`,
      )
    )[0]?.n;
  /** A row as it was written before 0047: the owner, with triggers off, puts old scopes on it. */
  const old = async (k: "A" | "B", scopes: readonly string[]) => {
    const made = await make(k, ["actions:read"]);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update api_keys set scopes = ${`{${scopes.join(",")}}`}::text[] where id = ${made.id}`,
      );
    });
    return made;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ten.A = await createOrg(pgx.admin, "A");
    ten.B = await createOrg(pgx.admin, "B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the lists: five retired, none of them among the scopes a key can be created with", () => {
    expect([...RETIRED_API_KEY_SCOPES].sort()).toEqual([
      "connectors:write",
      "events:write",
      "quotes:bind",
      "quotes:write",
      "settings:write",
    ]);
    for (const s of RETIRED_API_KEY_SCOPES)
      expect(API_KEY_SCOPES as readonly string[]).not.toContain(s);
    expect(API_KEY_SCOPES).toContain("receipts:read"); // not tax-era: the receipt routes use it
  });

  it("a new key with any retired scope is refused for both tenants, alone or beside a current one, by the tenant role and by the owner", async () => {
    for (const k of ["A", "B"] as const) {
      const before = await keys(k);
      for (const s of RETIRED_API_KEY_SCOPES) {
        await expectDbError(make(k, [s]), RETIRED);
        await expectDbError(make(k, ["actions:read", s]), RETIRED);
        await expectDbError(
          pgx.admin.execute(
            sql`insert into api_keys (id, org_id, prefix, secret_hash, scopes)
                values (gen_random_uuid(), ${ten[k]}, ${`lr_test_${k.toLowerCase()}${String(RETIRED_API_KEY_SCOPES.indexOf(s)).padStart(7, "0")}`},
                        ${"a".repeat(64)}, ${`{${s}}`}::text[])`,
          ),
          RETIRED,
        );
      }
      // The same owner insert with a current scope is accepted: the refusals above are the
      // trigger's, not a malformed row's.
      await pgx.admin.execute(
        sql`insert into api_keys (id, org_id, prefix, secret_hash, scopes)
            values (gen_random_uuid(), ${ten[k]}, ${`lr_test_${k.toLowerCase()}9999999`},
                    ${"a".repeat(64)}, '{actions:read}'::text[])`,
      );
      expect(await keys(k)).toBe((before ?? 0) + 1);
      // Current scopes are created as before.
      await make(k, ["actions:write", "receipts:read"]);
      expect(await keys(k)).toBe((before ?? 0) + 2);
    }
  });

  it("a key written before 0047 still verifies, without its retired scopes, and can be revoked; the other tenant's key is untouched", async () => {
    const a = await old("A", ["quotes:write", "receipts:read"]);
    const b = await old("B", ["quotes:bind", "connectors:write"]);
    const va = await verifyApiKey(app, a.key, { pepper });
    expect([va.orgId, va.scopes]).toEqual([ten.A, ["receipts:read"]]);
    // Only retired scopes: the key is known and opens nothing.
    const vb = await verifyApiKey(app, b.key, { pepper });
    expect([vb.orgId, vb.scopes]).toEqual([ten.B, []]);
    // The stored rows are as they were.
    const stored = await queryRows<{ id: string; scopes: string[] }>(
      pgx.admin,
      sql`select id, scopes from api_keys where id in (${a.id}, ${b.id}) order by org_id`,
    );
    expect(new Map(stored.map((r) => [r.id, r.scopes]))).toEqual(
      new Map([
        [a.id, ["quotes:write", "receipts:read"]],
        [b.id, ["quotes:bind", "connectors:write"]],
      ]),
    );
    // Revoking an old key works (the check constraint still lists its scopes), per tenant.
    expect(await withOrg(app, ten.A, (tx) => revokeApiKey(tx, a.id))).toBe("revoked");
    await expect(verifyApiKey(app, a.key, { pepper })).rejects.toThrow();
    expect((await verifyApiKey(app, b.key, { pepper })).orgId).toBe(ten.B);
  });
});

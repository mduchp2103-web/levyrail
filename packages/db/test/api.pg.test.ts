// REAL POSTGRES group: API keys and idempotency under role levyrail_app (brief 15, PR A).
import { requestFingerprint } from "@levyrail/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  apiKeys,
  beginIdempotent,
  createApiKey,
  idempotencyKeys,
  revokeApiKey,
  verifyApiKey,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const pepper = "test-pepper-test-pepper-test-pepper-0123";

describePg("API keys and idempotency (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ids = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ids.A = await createOrg(pgx.admin, "A");
    ids.B = await createOrg(pgx.admin, "B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("verifies without an org context, and B can neither see nor revoke A's key", async () => {
    const k = await withOrg(app, ids.A, (tx) =>
      createApiKey(tx, ids.A, ["actions:write"], { pepper }),
    );
    expect((await verifyApiKey(app, k.key, { pepper })).orgId).toBe(ids.A);
    expect(await withOrg(app, ids.B, (tx) => tx.select().from(apiKeys))).toEqual([]);
    await expectDbError(
      withOrg(app, ids.B, (tx) => revokeApiKey(tx, k.id)),
      /not found/,
    );
    await expectDbError(
      withOrg(app, ids.B, (tx) => createApiKey(tx, ids.A, ["actions:write"], { pepper })),
      /row-level security/,
    );
    await withOrg(app, ids.A, (tx) => revokeApiKey(tx, k.id));
    await expect(verifyApiKey(app, k.key, { pepper })).rejects.toThrow(/revoked/);
  });

  it("the app role cannot update or delete keys directly", async () => {
    await withOrg(app, ids.A, (tx) => createApiKey(tx, ids.A, ["actions:write"], { pepper }));
    await expectDbError(
      withOrg(app, ids.A, (tx) => tx.execute(sql`update api_keys set revoked_at = now()`)),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, ids.A, (tx) => tx.execute(sql`delete from api_keys`)),
      /permission denied/,
    );
  });

  it("two concurrent requests with one key: one new, one in_flight", async () => {
    const fp = requestFingerprint("POST", "/v1/quotes", { n: 1 });
    const now = new Date("2026-11-19T10:00:00Z");
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        withOrg(app, ids.A, (tx) =>
          beginIdempotent(tx, ids.A, "race", "POST", "/v1/quotes", fp, now),
        ),
      ),
    );
    expect(results.filter((r) => r.outcome === "new")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "in_flight")).toHaveLength(7);
  });

  it("idempotency rows are per org", async () => {
    const fp = requestFingerprint("POST", "/p", null);
    await withOrg(app, ids.A, (tx) =>
      beginIdempotent(tx, ids.A, "iso", "POST", "/p", fp, new Date()),
    );
    expect(await withOrg(app, ids.B, (tx) => tx.select().from(idempotencyKeys))).toEqual([]);
  });
});

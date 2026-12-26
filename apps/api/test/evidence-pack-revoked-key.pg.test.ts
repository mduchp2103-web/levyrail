// REAL POSTGRES, ADR-034 §4.1 and #1401: while a key that signed a receipt is revoked, the contract
// cannot list it before its `untrusted_from`, so the private pack of that receipt cannot be built:
// `503 service_unavailable` with `Retry-After`, never a 500, never an unsigned guess. The answer and the
// log name neither the kid nor the id. Two tenants (A, B), each with an action signed by the key; a
// credential of A learns nothing of B's by this answer (B's id is the generic 404, not a 503).
import { createApiKey } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { verifiedAction } from "./verified-action.js";

const KID = "lr-202612-02d449a3";
const ISS = "https://api.pack-revoked.example";

describePg("the private pack of a receipt signed by a revoked key (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const logged: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      KID,
      Buffer.alloc(32, 0x11),
      ISS,
    ]);
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      receiptIssuer: ISS,
      verifyHashKey: new Uint8Array(32).fill(7),
      logger: { error: (m: string) => logged.push(m) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("is a 503 with Retry-After, no store, no kid or id; the other tenant's id is the 404; before the revoke it is a 200", async () => {
    const a = await delegatedTenant(pgx, "RvA", 1_000_000n, { personOwner: true });
    const b = await delegatedTenant(pgx, "RvB", 1_000_000n, { personOwner: true });
    const ida = await verifiedAction(pgx, app, a, KID);
    const idb = await verifiedAction(pgx, app, b, KID);
    const keyOf = async (t: { org: string; agent: string }) =>
      (
        await createApiKey(pgx.admin, t.org, ["receipts:read"], {
          pepper: PEPPER,
          agentId: t.agent,
        })
      ).key;
    const [ka, kb] = [await keyOf(a), await keyOf(b)];
    const get = (id: string, key: string) =>
      app.request(`/v1/actions/${id}/evidence-pack`, {
        headers: { Authorization: `Bearer ${key}` },
      });

    expect((await get(ida, ka)).status).toBe(200);
    expect((await get(idb, kb)).status).toBe(200);

    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [KID]);
    for (const [id, key] of [
      [ida, ka],
      [idb, kb],
    ] as const) {
      const r = await get(id, key);
      expect(r.status).toBe(503);
      expect(r.headers.get("Retry-After")).toBe("60");
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(r.headers.get("Content-Disposition")).toBeNull();
      const text = await r.text();
      expect(JSON.parse(text)).toMatchObject({ code: "service_unavailable", status: 503 });
      for (const out of [text, ...logged]) {
        expect(out).not.toContain(KID);
        expect(out).not.toContain(id);
      }
    }
    expect(logged.length).toBeGreaterThanOrEqual(2);
    // A's credential on B's id: the generic 404, the same as an unknown id (not the 503 of B's receipt).
    expect((await get(idb, ka)).status).toBe(404);
  });
});

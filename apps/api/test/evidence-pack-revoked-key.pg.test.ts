// REAL POSTGRES, ADR-034 §4.1 and #1401: the private pack of a receipt whose signing key is
// revoked is still served: its `jwks.json` lists the key as revoked, with `untrusted_from`, so a reader sees
// it, and nothing is logged. Two tenants (A, B), each with an action signed by the key; a credential of A
// learns nothing of B's (B's id is the generic 404).
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReceiptKeysResponse } from "@levyrail/contracts/api";
import { createApiKey } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { verifiedAction } from "./verified-action.js";

const KID = "lr-202612-02d449a3";
const ISS = "https://api.pack-revoked.example";
const unzip = (bytes: Buffer) => {
  const at = join(mkdtempSync(join(tmpdir(), "pack-revoked-")), "p.zip");
  writeFileSync(at, bytes);
  return (file: string) => execFileSync("unzip", ["-p", at, file]).toString();
};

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

  it("is served and its jwks.json lists the key as revoked, with untrusted_from; the other tenant's id is the 404", async () => {
    const a = await delegatedTenant(pgx, "RvA", 1_000_000n);
    const b = await delegatedTenant(pgx, "RvB", 1_000_000n);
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
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      const files = unzip(Buffer.from(await r.arrayBuffer()));
      expect(files("receipt.json")).toContain(KID);
      const { keys } = ReceiptKeysResponse.parse(JSON.parse(files("jwks.json")));
      expect(keys.map((k) => [k.kid, k.status])).toEqual([[KID, "revoked"]]);
      expect(keys[0]?.untrusted_from).toBe(keys[0]?.created_at);
    }
    expect(logged).toEqual([]);
    // A's credential on B's id: the generic 404, the same as an unknown id.
    expect((await get(idb, ka)).status).toBe(404);
  });
});

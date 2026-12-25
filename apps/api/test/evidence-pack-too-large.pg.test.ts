// REAL POSTGRES, ADR-034 §4.1: a pack over a limit is `413 pack_too_large` on the two private routes
// too (the public one is in evidence-pack-public-limits.test.ts), never a partial file, never stored.
// The builder is the only stub: it throws what a pack over 25 MiB throws. Two tenants (A, B): the
// other tenant's id is still the 404, not the 413 (the size of a receipt of another org is not shown).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { verificationWorld } from "../../../packages/db/test/verification-fixtures.js";

vi.mock("@levyrail/evidence-pack", async (orig) => {
  const real = await orig<typeof import("@levyrail/evidence-pack")>();
  return {
    ...real,
    servePack: () => {
      throw new real.PackTooLargeError("the pack is over 25 MiB");
    },
  };
});

import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { verifiedAction } from "./verified-action.js";

const SECRET = "s".repeat(40);

describePg("a pack over its limit on the private routes (ADR-034 §4.1, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: ReturnType<typeof verificationWorld>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Pl");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      receiptIssuer: "https://api.too-large.example",
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const session = async (org: string): Promise<{ Cookie: string }> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${org}::uuid, 'owner', ${personId}::uuid, 'owner')`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return { Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}` };
  };

  it("an action and a verification: 413 with the problem, no body of a pack; the other tenant's id is 404", async () => {
    const a = await delegatedTenant(pgx, "PlA", 1_000_000n);
    const b = await delegatedTenant(pgx, "PlB", 1_000_000n);
    const action = await verifiedAction(pgx, app, a, null);
    const [va] = await w.pair();
    const { id: verification } = await w.create(va);
    const ownerA = await session(a.org);
    const ownerVa = await session(va.org);
    const ownerB = await session(b.org);

    for (const [path, who] of [
      [`/v1/actions/${action}/evidence-pack`, ownerA],
      [`/v1/verifications/${verification}/evidence-pack`, ownerVa],
    ] as const) {
      const r = await app.request(path, { headers: who });
      expect(r.status).toBe(413);
      expect(r.headers.get("Content-Type")).toContain("application/problem+json");
      expect(r.headers.get("Content-Disposition")).toBeNull();
      expect(await r.json()).toMatchObject({
        code: "pack_too_large",
        status: 413,
        retryable: false,
      });
      // B asking for A's receipt learns nothing of its size: the generic 404.
      expect((await app.request(path, { headers: ownerB })).status).toBe(404);
    }
  });
});

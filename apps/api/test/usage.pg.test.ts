// REAL POSTGRES, the runtime role (row-level security applies): GET /v1/usage keeps an agency
// and its client apart. Through `app_org_visible` the agency's role can read its client's rows of
// `org_daily_usage`; the route must show only the org of the credential. Three tenants.
import { randomUUID } from "node:crypto";
import { UsageResponse } from "@levyrail/contracts/api";
import { takeActionQuota, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";

const SECRET = "s".repeat(40);

describePg("GET /v1/usage as the runtime role (real Postgres)", () => {
  let pg: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    pg = await freshPostgres();
    app = createApp({
      db: pg.app,
      apiKey: { pepper: "p".repeat(40) },
      session: { sessionSecret: SECRET },
      dailyActionLimit: 10,
    });
  });
  afterAll(async () => {
    await pg.close();
  });

  const cookieOf = async (org: string, name: string): Promise<string> => {
    const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pg.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`${name}-${id.slice(0, 8)}@example.com`})`,
    );
    await pg.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
    );
    await pg.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from (select clock_timestamp() as c) t`);
    return `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`;
  };
  const take = async (org: string, n: number) => {
    // As the API does: the runtime role, inside the org's own transaction.
    for (let i = 0; i < n; i++)
      expect(await withOrg(pg.app, org, (tx) => takeActionQuota(tx, 10))).toBe(true);
  };
  const usedBy = async (cookie: string) => {
    const res = await app.request("/v1/usage", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    return UsageResponse.parse(await res.json()).actions;
  };

  it("each org sees its own count: an agency not its client's, a client not its agency's, B neither", async () => {
    const agency = await createOrg(pg.admin, `agency-${randomUUID().slice(0, 8)}`, "platform");
    const client = await createOrg(
      pg.admin,
      `client-${randomUUID().slice(0, 8)}`,
      "seller",
      agency,
    );
    const other = await createOrg(pg.admin, `other-${randomUUID().slice(0, 8)}`, "seller");
    await take(agency, 2);
    await take(client, 4);
    await take(other, 1);
    // The premise: the agency's role does see its client's row (so the filter keeps it out).
    const visible: unknown = await withOrg(pg.app, agency, (tx) =>
      tx.execute(sql`select org_id from org_daily_usage`),
    );
    expect((visible as { rows: unknown[] }).rows.length).toBeGreaterThanOrEqual(2);
    expect(await usedBy(await cookieOf(agency, "pat"))).toMatchObject({ used: 2, remaining: 8 });
    expect(await usedBy(await cookieOf(client, "ann"))).toMatchObject({ used: 4, remaining: 6 });
    expect(await usedBy(await cookieOf(other, "bob"))).toMatchObject({ used: 1, remaining: 9 });
  });
});

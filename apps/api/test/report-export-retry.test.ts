// api-spec §4.12b and the contract (`openapi-review.test.ts`): the `503` of `GET /v1/report/export`
// when the limiter store cannot be read carries `Retry-After` (every 503 but the kill switch's does).
// A new file: the merged `report-export.test.ts` checks the status and the code of this case and stays
// as it is (hard rule 9). PGlite with all migrations; one org: the route refuses before any tenant
// read, and the two-tenant cases of the route are in `report-export.test.ts`.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import type { ExportStore } from "../src/routes/report-export.js";
import { PEPPER, T0, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);

let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
const calls: string[] = [];
const store: ExportStore = {
  read: () => {
    calls.push("read");
    return Promise.reject(new Error("must not be read"));
  },
  record: () => {
    calls.push("record");
    return Promise.reject(new Error("must not be recorded"));
  },
};
beforeEach(async () => {
  calls.length = 0;
  t = await setupActions();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SECRET },
    now: () => T0,
    reportExport: store,
    logger: { error: () => undefined },
  });
});
afterEach(async () => {
  await t.client.close();
});

describe("report export: the limiter cannot be read", () => {
  it("is 503 with Retry-After, and nothing is read or recorded", async () => {
    const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await t.db.execute(
      sql`insert into people (id, email) values (${person}::uuid, 'alice@example.com')`,
    );
    await t.db.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.A.org}::uuid, 'alice', ${person}::uuid, 'admin')`,
    );
    await t.db.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.A.org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    await t.db.execute(sql`drop function rate_limit_hit(text, integer, integer)`);
    const r = await app.request("/v1/report/export?month=2027-02", {
      headers: {
        Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
        "X-CSRF-Token": csrfToken(SECRET, id),
      },
    });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { code: string }).code).toBe("service_unavailable");
    expect(r.headers.get("Retry-After")).toBe("30");
    expect(calls).toEqual([]);
  });
});

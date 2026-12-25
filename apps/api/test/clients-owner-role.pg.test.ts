// REAL POSTGRES, ADR-017 §2.2 (finding C4-F1): `POST /v1/clients` is the `owner`'s. A `viewer`,
// an `approver` and an `admin` get `403 insufficient_role` (`required_role: owner`) after the
// per-session limit and before the body or the store is touched, so a viewer of one client cannot open another org
// under the account; an `owner` reaches the store. Two tenants: the people of org B are owners,
// so a refusal in org A cannot come from a shared org. The database function that adds the org
// reads no role yet (C1, with invitations); this file proves the route's gate only.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import { fakeHumanCheck } from "../src/auth/human-check.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import type { ClientsStore } from "../src/routes/clients.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);

describePg("POST /v1/clients is the owner's (ADR-017 §2.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let added: string[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    const store: ClientsStore = {
      list: () => Promise.resolve([]),
      switch: () => Promise.resolve({ kind: "not_found" }),
      add: (s: { sessionId: string }) => {
        added.push(s.sessionId);
        return Promise.resolve({ kind: "added", orgId: randomUUID() });
      },
    } as unknown as ClientsStore;
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      rateLimit: {
        ipHashKey: "k".repeat(40),
        socketAddress: () => "203.0.113.7",
        ipPerMinute: 10_000,
        keyPerMinute: 10_000,
      },
      auth: {
        authDb: pgx.app,
        limitDb: pgx.app,
        humanCheck: fakeHumanCheck(),
        emailSender: new FakeEmailSender(),
        ipHashKey: "k".repeat(40),
        appOrigin: "https://app.example.com",
        verify: { signupsPerIpDay: 1000, freeBudgetMicros: 5_000_000n },
      },
      clients: store,
      maxClients: 3,
      clientsPerHour: 1000,
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const person = async (t: DelegatedTenant, role: string) => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, ${role}, ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      id,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const add = (p: { cookie: string; csrf: string }, body: unknown) =>
    app.request("/v1/clients", {
      method: "POST",
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        "Content-Type": "application/json",
        "Idempotency-Key": `"k-${String(++n)}"`,
      },
      body: JSON.stringify(body),
    });

  it("a viewer, an approver and an admin are 403 insufficient_role before the body is read; an owner reaches the store", async () => {
    const a = await delegatedTenant(pgx, `CoA${String(++n)}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `CoB${String(++n)}`, 1_000_000n);
    added = [];
    for (const role of ["viewer", "approver", "admin"]) {
      const p = await person(a, role);
      // A body that would fail validation: the role is proven to be read before it.
      for (const body of [{}, { name: "Client X" }]) {
        const r = await add(p, body);
        const j = (await r.json()) as { code?: string; required_role?: string };
        expect([r.status, j.code, j.required_role], role).toEqual([
          403,
          "insufficient_role",
          "owner",
        ]);
      }
    }
    expect(added).toEqual([]);
    // The owners of org A and of org B reach the store.
    for (const t of [a, b]) {
      const p = await person(t, "owner");
      const r = await add(p, { name: "Client X" });
      expect(r.status).toBe(201);
      expect(added).toContain(p.id);
    }
  });
});

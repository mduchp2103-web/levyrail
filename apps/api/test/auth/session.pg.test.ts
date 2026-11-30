// REAL POSTGRES, the API's tenant pool running as levyrail_app (row-level security applies).
// ADR-005 §5.4: a session reads and ends only what is its own. Three orgs: an agency P with its
// client A (P's child), and an unrelated B. PGlite runs as superuser and cannot show this.
import { randomUUID } from "node:crypto";
import { authEvents } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";

const SECRET = "s".repeat(40);

describePg("session routes as the runtime role (real Postgres)", () => {
  let pg: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  interface Signed {
    id: string;
    cookie: string;
    csrf: string;
    user: string;
    org: string;
  }
  let p: Signed;
  let a: Signed;
  let b: Signed;

  /** The owner inserts person, user and session (no sign-in function yet). */
  async function signIn(org: string, name: string): Promise<Signed> {
    const person = randomUUID();
    const user = randomUUID();
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pg.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`${name}-${id.slice(0, 8)}@example.com`})`,
    );
    await pg.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
    );
    // One timestamp for both columns: two clock_timestamp() calls can differ by a microsecond
    // and break the check `expires_at <= created_at + 8 hours` (C6 review of #313).
    await pg.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from (select clock_timestamp() as c) t`);
    return {
      id,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      org,
    };
  }
  const get = async (s: Signed) => {
    const res = await app.request("/v1/session", { headers: { Cookie: s.cookie } });
    return {
      status: res.status,
      body: (await res.json()) as { user?: { id: string }; org?: { id: string; name: string } },
    };
  };
  const events = async (org: string) =>
    (await pg.admin.select().from(authEvents).where(eq(authEvents.orgId, org))).map((e) => e.kind);

  beforeAll(async () => {
    pg = await freshPostgres();
    // pg.app: every connection runs as levyrail_app, like DATABASE_URL in production.
    app = createApp({
      db: pg.app,
      apiKey: { pepper: "p".repeat(40) },
      session: { sessionSecret: SECRET },
    });
    const orgP = await createOrg(pg.admin, "P", "platform");
    const orgA = await createOrg(pg.admin, "A", "seller", orgP);
    const orgB = await createOrg(pg.admin, "B", "seller");
    p = await signIn(orgP, "pat");
    a = await signIn(orgA, "ann");
    b = await signIn(orgB, "bob");
  }, 120_000);
  afterAll(async () => {
    await pg.close();
  });

  it("each session reads its own user and org under row-level security", async () => {
    for (const s of [p, a, b]) {
      const r = await get(s);
      expect(r.status).toBe(200);
      expect(r.body.user?.id).toBe(s.user);
      expect(r.body.org?.id).toBe(s.org);
    }
    // The agency P can see its client A through app_org_visible, but its session answers P only.
    const parent = await get(p);
    expect(JSON.stringify(parent.body)).not.toContain(a.org);
    expect(JSON.stringify(parent.body)).not.toContain(a.user);
  });

  it("as the runtime role each session answers its own person's address and nobody else's (#321)", async () => {
    const seen = new Map<string, string>();
    for (const s of [p, a, b]) {
      const r = await get(s);
      expect(r.status).toBe(200);
      const email = (r.body.user as { email?: string } | undefined)?.email ?? "";
      expect(email).toMatch(/^[a-z]+-[0-9a-f]{8}@example\.com$/);
      expect(email).toContain(s.id.slice(0, 8)); // the address inserted for this session's person
      seen.set(s.id, JSON.stringify(r.body));
    }
    // No answer carries another session's address: the agency P does not see its client A's.
    for (const s of [p, a, b])
      for (const other of [p, a, b])
        if (other !== s) expect(seen.get(s.id)).not.toContain(other.id.slice(0, 8) + "@");
  });

  it("sign-out as the runtime role ends only that session and records it in that org only", async () => {
    const res = await app.request("/v1/session", {
      method: "DELETE",
      headers: { Cookie: a.cookie, "X-CSRF-Token": a.csrf },
    });
    expect(res.status).toBe(204);
    expect((await get(a)).status).toBe(401);
    expect((await get(p)).status).toBe(200); // the parent agency's session is untouched
    expect((await get(b)).status).toBe(200);
    expect(await events(a.org)).toEqual(["signed_out"]);
    expect(await events(p.org)).toEqual([]);
    expect(await events(b.org)).toEqual([]);
  });

  it("a session cookie sealed for another org's session id with a guessed secret is refused", async () => {
    // B's session id is known to an attacker; without B's secret the database returns no row.
    const forged = `${SESSION_COOKIE}=${sealSession(SECRET, b.id, newSessionSecret().secret)}`;
    const res = await app.request("/v1/session", { headers: { Cookie: forged } });
    expect(res.status).toBe(401);
    expect((await get(b)).status).toBe(200);
  });
});

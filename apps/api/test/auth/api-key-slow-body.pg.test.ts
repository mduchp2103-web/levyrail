// REAL POSTGRES, R6-14b: a session that ends (sign-out, account lock) while the body of
// `POST /v1/api-keys` is still arriving makes no key. The session is active when the request
// starts; the body is held open, the session ends, then the body completes. Two tenants (A, B):
// what happens to A changes nothing for B, whose slow request still makes its key.
import { randomUUID } from "node:crypto";
import { actionAgents, apiKeys } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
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
const PEPPER = "p".repeat(40);

interface Signed {
  id: string;
  org: string;
  headers: Record<string, string>;
}

describePg("POST /v1/api-keys reads the session again when the body has arrived (R6-14b)", () => {
  let pg: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let a: Signed;
  let b: Signed;

  async function signIn(name: string): Promise<Signed> {
    const org = await createOrg(pg.admin, name, "seller");
    const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pg.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`${name.toLowerCase()}-${id}@example.com`})`,
    );
    await pg.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
    );
    await pg.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from (select clock_timestamp() as c) t`);
    return {
      id,
      org,
      headers: {
        Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
        "X-CSRF-Token": csrfToken(SECRET, id),
        "Content-Type": "application/json",
      },
    };
  }

  /** Sends the request, runs `meanwhile` once the route waits for the body, then ends the body. */
  async function slow(s: Signed, body: unknown, meanwhile: () => Promise<unknown>) {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    let reading!: () => void;
    const waiting = new Promise<void>((r) => (reading = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let sent = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(bytes.slice(0, 1));
            return;
          }
          reading(); // the first byte was taken: the session check is behind us
          await released;
          c.enqueue(bytes.slice(1));
          c.close();
        },
      },
      { highWaterMark: 0 },
    );
    const answer = app.request("/v1/api-keys", {
      method: "POST",
      headers: s.headers,
      body: stream,
      duplex: "half",
    } as RequestInit);
    await waiting;
    await meanwhile();
    release();
    return answer;
  }

  const made = async (s: Signed) => ({
    keys: (await pg.admin.select().from(apiKeys).where(eq(apiKeys.orgId, s.org))).length,
    agents: (await pg.admin.select().from(actionAgents).where(eq(actionAgents.orgId, s.org)))
      .length,
  });
  const signOut = (s: Signed) =>
    pg.admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${s.id}::uuid`,
    );
  const lock = (s: Signed) =>
    pg.admin.execute(sql`select lock_account(${s.org}::uuid, 'operator one', 'test')`);

  beforeAll(async () => {
    pg = await freshPostgres();
    app = createApp({
      db: pg.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
  }, 120_000);
  beforeEach(async () => {
    a = await signIn("A");
    b = await signIn("B");
  });
  afterAll(async () => {
    await pg.close();
  });

  const bodies = [{ kind: "agent", agent_name: "late" }, { kind: "human" }];

  it("signed out meanwhile: 401, the cookies cleared, no key and no agent; the other tenant's slow request makes its key", async () => {
    for (const body of bodies) {
      const res = await slow(a, body, () => signOut(a));
      expect(res.status).toBe(401);
      expect(((await res.json()) as { code: string }).code).toBe("unauthorized");
      expect(res.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=;`);
      expect(await made(a)).toEqual({ keys: 0, agents: 0 });
      a = await signIn("A2");
    }
    expect((await slow(b, bodies[0], () => signOut(a))).status).toBe(201);
    expect(await made(b)).toEqual({ keys: 1, agents: 1 });
  });

  it("locked meanwhile: 403 account_locked, no key and no agent; the other tenant is not locked", async () => {
    for (const body of bodies) {
      const res = await slow(a, body, () => lock(a));
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("account_locked");
      expect(await made(a)).toEqual({ keys: 0, agents: 0 });
      a = await signIn("A3");
    }
    expect((await slow(b, bodies[1], () => lock(a))).status).toBe(201);
    expect(await made(b)).toEqual({ keys: 1, agents: 0 });
  });

  it("nothing changed meanwhile: a slow request makes its key as before", async () => {
    for (const s of [a, b]) {
      expect((await slow(s, bodies[0], () => Promise.resolve())).status).toBe(201);
      expect(await made(s)).toEqual({ keys: 1, agents: 1 });
    }
  });
});

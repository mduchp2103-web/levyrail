// REAL POSTGRES, ADR-017 §2.2 (docs/api-spec-v1.md §6.3b): `POST /v1/connectors/accounts` and
// `DELETE /v1/connectors/accounts/{id}` need `admin`. A `viewer` or an `approver` is
// `403 insufficient_role` with `required_role: admin`, before the body, the provider check, the
// rate limit or the database are touched; an `admin` and an `owner` pass. Two tenants (A, B).
import { randomBytes, randomUUID } from "node:crypto";
import type { ConnectorKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const PATH = "/v1/connectors/accounts";
const STRIPE = { provider: "stripe", label: "Main", secret: "rk_live_SECRETsecret123", read_only_confirmed: true }; // prettier-ignore
const ROLES = ["viewer", "approver", "admin", "owner"] as const;

interface Person {
  cookie: string;
  csrf: string;
}

describePg("connector account routes need admin (ADR-017 §2.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let asked = 0;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      connectors: {
        key: KEY,
        get: () => {
          asked += 1;
          return Promise.resolve({
            status: 200,
            body: { type: "bot", access_scopes: [{ handle: "read_orders" }] },
          });
        },
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    asked = 0;
  });

  const signIn = async (t: DelegatedTenant, role: string): Promise<Person> => {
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
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const send = (p: Person, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const tenants = async () => {
    const k = String(++n);
    return {
      a: await delegatedTenant(pgx, `CrA${k}`, 1_000_000n),
      b: await delegatedTenant(pgx, `CrB${k}`, 1_000_000n),
    };
  };
  const accountsOf = (t: DelegatedTenant) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from connector_accounts where org_id = ${t.org}::uuid`,
    ).then((r) => Number(r[0]?.n));
  /** An account made the way a person makes it: an owner of the org posts a key. */
  const account = async (t: DelegatedTenant) => {
    const r = await send(await signIn(t, "owner"), "POST", PATH, STRIPE);
    expect(r.status).toBe(201);
    return ((await r.json()) as { id: string }).id;
  };

  it.each(["viewer", "approver"] as const)(
    "POST as %s: 403 insufficient_role (admin), nothing stored, the provider is never asked",
    async (role) => {
      const { a } = await tenants();
      const p = await signIn(a, role);
      const r = await send(p, "POST", PATH, STRIPE);
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code: "insufficient_role", required_role: "admin" });
      expect(await accountsOf(a)).toBe(0);
      expect(asked).toBe(0);
    },
  );

  it.each(["admin", "owner"] as const)("POST as %s is allowed", async (role) => {
    const { a, b } = await tenants();
    const r = await send(await signIn(a, role), "POST", PATH, STRIPE);
    expect(r.status).toBe(201);
    expect([await accountsOf(a), await accountsOf(b)]).toEqual([1, 0]);
  });

  it("the role is read before the body: a viewer's bad body is the role refusal, not a validation one", async () => {
    const { a } = await tenants();
    const r = await send(await signIn(a, "viewer"), "POST", PATH, { nonsense: true });
    expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([
      403,
      "insufficient_role",
    ]);
  });

  it.each(["viewer", "approver"] as const)(
    "DELETE as %s: 403 insufficient_role (admin), the account stays live",
    async (role) => {
      const { a } = await tenants();
      const id = await account(a);
      const r = await send(await signIn(a, role), "DELETE", `${PATH}/${id}`);
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code: "insufficient_role", required_role: "admin" });
      const live = await queryRows<{ revoked: boolean }>(
        pgx.admin,
        sql`select (revoked_at is not null) as revoked from connector_accounts where id = ${id}::uuid`,
      );
      expect(live[0]?.revoked).toBe(false);
    },
  );

  it.each(ROLES.slice(2))(
    "DELETE as %s revokes; another org's id is the generic 404",
    async (role) => {
      const { a, b } = await tenants();
      const own = await account(a);
      const foreign = await account(b);
      const p = await signIn(a, role);
      expect((await send(p, "DELETE", `${PATH}/${foreign}`)).status).toBe(404);
      expect((await send(p, "DELETE", `${PATH}/${own}`)).status).toBe(200);
    },
  );
  it("a refused role is not counted: eleven posts of a viewer leave the org's bucket for an admin", async () => {
    const { a } = await tenants();
    const viewer = await signIn(a, "viewer");
    for (let i = 0; i < 11; i++)
      expect((await send(viewer, "POST", PATH, STRIPE)).status).toBe(403);
    expect(asked).toBe(0);
    expect((await send(await signIn(a, "admin"), "POST", PATH, STRIPE)).status).toBe(201);
  });

  it("DELETE as viewer is the role refusal whatever the id: malformed, unknown, or another org's", async () => {
    const { a, b } = await tenants();
    const foreign = await account(b);
    const viewer = await signIn(a, "viewer");
    for (const id of ["not-a-uuid", randomUUID(), foreign]) {
      const r = await send(viewer, "DELETE", `${PATH}/${id}`);
      expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([
        403,
        "insufficient_role",
      ]);
    }
    const left = await queryRows<{ revoked: boolean }>(
      pgx.admin,
      sql`select (revoked_at is not null) as revoked from connector_accounts where id = ${foreign}::uuid`,
    );
    expect(left[0]?.revoked).toBe(false);
  });
});

// REAL POSTGRES, ADR-017 §2.2 (api-spec §6.3b): `POST /v1/connectors/oauth/:provider/start`,
// `POST /v1/chat/slack/install` and `DELETE /v1/chat/slack/installation` need `admin`. A `viewer`
// or an `approver` is `403 insufficient_role` (`required_role: admin`) before the body is read, a
// flow is written or anything is asked of a provider; an `admin` and an `owner` pass. Reading the
// installation stays open to every role. Two tenants (A, B), each with its own signed-in people.
import { randomBytes, randomUUID } from "node:crypto";
import type { ConnectorKey } from "@levyrail/db";
import type { FetchLike } from "@levyrail/oauth-core";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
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
import type { Env } from "../src/auth.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { dbConnectFlowStore } from "../src/db-connect-flow-store.js";
import { dbSlackInstallStore } from "../src/db-slack-install-store.js";
import { registerConnectOAuthRoutes } from "../src/routes/connect-oauth.js";
import { signedInGate } from "../src/routes/signed-in.js";
import { registerSlackInstallRoutes } from "../src/routes/slack-install.js";

const SECRET = "s".repeat(40);
const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const ORIGIN = "https://app.levyrail.test";
const START = "/v1/connectors/oauth/notion/start";
const INSTALL = "/v1/chat/slack/install";
const INSTALLATION = "/v1/chat/slack/installation";

interface Person {
  cookie: string;
  csrf: string;
}

describePg("connect and install routes need admin (ADR-017 §2.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let fetched = 0;
  let app: Hono<Env>;

  const fetch: FetchLike = () => {
    fetched += 1;
    return Promise.resolve({ status: 200, text: () => Promise.resolve("{}") });
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    const signedIn = signedInGate({
      db: pgx.app,
      apiKey: { pepper: "p".repeat(32) },
      session: { sessionSecret: SECRET },
    });
    app = new Hono<Env>();
    registerConnectOAuthRoutes(app, {
      providers: {
        notion: { clientId: "notion-client", clientSecret: "notion-secret-0123456789" },
      },
      flows: dbConnectFlowStore(pgx.app),
      fetch,
      appOrigin: ORIGIN,
      signedIn,
      key: KEY,
      get: () => {
        fetched += 1;
        return Promise.resolve("unavailable");
      },
    });
    registerSlackInstallRoutes(app, {
      client: { clientId: "1234567890.0987654321", clientSecret: "slack-secret-0123456789" },
      store: dbSlackInstallStore(pgx.app),
      fetch,
      appOrigin: ORIGIN,
      signedIn,
      sealInstallation: () => {
        throw new Error("no installation is sealed in these tests");
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    fetched = 0;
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
  const send = (p: Person, method: string, path: string, body?: string) =>
    app.request(path, {
      method,
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
    });
  const tenants = async () => {
    const k = String(++n);
    return {
      a: await delegatedTenant(pgx, `CiA${k}`, 1_000_000n),
      b: await delegatedTenant(pgx, `CiB${k}`, 1_000_000n),
    };
  };
  const refusal = async (r: Response) => ({
    ...((await r.json()) as { code?: string; required_role?: string }),
    status: r.status,
  });
  const flowsOf = (t: DelegatedTenant) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from oauth_flows where org_id = ${t.org}::uuid`,
    ).then((r) => Number(r[0]?.n));
  const liveInstallations = (t: DelegatedTenant) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from slack_installations where org_id = ${t.org}::uuid and revoked_at is null`,
    ).then((r) => Number(r[0]?.n));
  /** A live installation of the org, installed by its owner (a row, as the install function leaves it). */
  let teams = 0;
  const install = async (t: DelegatedTenant) => {
    const team = `TR${String(++teams).padStart(4, "0")}X`;
    await signIn(t, "owner");
    const id = randomUUID();
    await pgx.admin.execute(sql`
      insert into slack_installations (id, org_id, team_id, credential_ref, installed_by_user_id, installed_at)
      select ${id}::uuid, ${t.org}::uuid, ${team}, ${`slack-installation/${id}`}, u.id, clock_timestamp()
        from users u where u.org_id = ${t.org}::uuid limit 1`);
  };

  it.each(["viewer", "approver"] as const)(
    "OAuth start as %s: 403 insufficient_role (admin), no flow written, no provider asked",
    async (role) => {
      const { a } = await tenants();
      const r = await send(await signIn(a, role), "POST", START, "{}");
      expect(await refusal(r)).toMatchObject({
        status: 403,
        code: "insufficient_role",
        required_role: "admin",
      });
      expect([await flowsOf(a), fetched]).toEqual([0, 0]);
    },
  );

  it.each(["admin", "owner"] as const)(
    "OAuth start as %s is allowed, in its own org only",
    async (role) => {
      const { a, b } = await tenants();
      const r = await send(await signIn(a, role), "POST", START, "{}");
      expect(r.status).toBe(200);
      expect([await flowsOf(a), await flowsOf(b)]).toEqual([1, 0]);
    },
  );

  it("OAuth start: the role is read before the body (a viewer's bad body is the role refusal)", async () => {
    const { a } = await tenants();
    const r = await send(await signIn(a, "viewer"), "POST", START, "{not json");
    expect((await refusal(r)).code).toBe("insufficient_role");
  });

  it.each(["viewer", "approver"] as const)(
    "Slack install as %s: 403 insufficient_role (admin), no flow written",
    async (role) => {
      const { a } = await tenants();
      const r = await send(await signIn(a, role), "POST", INSTALL);
      expect(await refusal(r)).toMatchObject({
        status: 403,
        code: "insufficient_role",
        required_role: "admin",
      });
      expect(await flowsOf(a)).toBe(0);
    },
  );

  it("Slack install: the role is read before the body (a viewer's body is the role refusal)", async () => {
    const { a } = await tenants();
    const r = await send(await signIn(a, "viewer"), "POST", INSTALL, '{"org_id":"x"}');
    expect((await refusal(r)).code).toBe("insufficient_role");
  });

  it.each(["admin", "owner"] as const)("Slack install as %s is allowed", async (role) => {
    const { a, b } = await tenants();
    const r = await send(await signIn(a, role), "POST", INSTALL);
    expect(r.status).toBe(200);
    expect([await flowsOf(a), await flowsOf(b)]).toEqual([1, 0]);
  });

  it.each(["viewer", "approver"] as const)(
    "Slack uninstall as %s: 403 insufficient_role (admin), the installation stays live",
    async (role) => {
      const { a } = await tenants();
      await install(a);
      const r = await send(await signIn(a, role), "DELETE", INSTALLATION);
      expect(await refusal(r)).toMatchObject({
        status: 403,
        code: "insufficient_role",
        required_role: "admin",
      });
      expect(await liveInstallations(a)).toBe(1);
    },
  );

  it("Slack uninstall as admin revokes its own org's installation and leaves the other org's", async () => {
    const { a, b } = await tenants();
    await install(a);
    await install(b);
    const r = await send(await signIn(a, "admin"), "DELETE", INSTALLATION);
    expect(r.status).toBe(200);
    expect([await liveInstallations(a), await liveInstallations(b)]).toEqual([0, 1]);
  });

  it("reading the installation stays open to a viewer", async () => {
    const { a } = await tenants();
    await install(a);
    const r = await send(await signIn(a, "viewer"), "GET", INSTALLATION);
    expect(r.status).toBe(200);
  });
});

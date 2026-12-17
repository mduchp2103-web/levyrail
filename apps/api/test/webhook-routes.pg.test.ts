// REAL POSTGRES, docs/api-spec-v1.md §4.19 and ADR-028 §2.1, §2.5, §2.6: the endpoint routes over
// `dbWebhookStore` under role levyrail_app: the secret in the vault, `create_webhook_endpoint()` with
// its `created` event and caps, `set_webhook_endpoint_active()`. Two tenants (A, B), each with two
// sites. What is proved: an endpoint is A's and only A's reads or changes it, the secret is shown once
// and is in no endpoint row or event, the URL is stored as its href, the sixth active endpoint is
// refused, and a viewer sees the host only.
import { randomUUID } from "node:crypto";
import { CreatedWebhookEndpoint, WebhookEndpointList } from "@levyrail/contracts/api";
import { cmsSites, kekFromBytes } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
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
import { dbWebhookStore } from "../src/db-webhook-store.js";
import { WebhookRoleRefused } from "../src/routes/webhooks.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const LIST = "/v1/webhooks/endpoints";

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}

describePg("webhook endpoint routes (§4.19, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      webhooks: dbWebhookStore(pgx.app, kekFromBytes(Buffer.alloc(32, 7))),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant, role: string): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`w-${id.slice(0, 8)}@example.com`})`,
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
      user,
      org: t.org,
    };
  };
  /** A tenant with a second site (hard rule 16). */
  const tenant = async (name: string) => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    await pgx.admin.insert(cmsSites).values({
      orgId: t.org,
      kind: "wordpress",
      baseUrl: `https://${name.toLowerCase()}-2.example`,
      credentialRef: "WP_DEMO",
    });
    return t;
  };
  const tenants = async () => {
    const k = String(++n);
    const a = await tenant(`WhA${k}`);
    const b = await tenant(`WhB${k}`);
    return { a, b, pa: await signIn(a, "admin"), pb: await signIn(b, "admin") };
  };
  const call = (p: Person, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = async (p: Person, url: string, types = ["action.execution"]) => {
    const r = await call(p, "POST", LIST, { url, event_types: types });
    return { status: r.status, text: await r.text() };
  };
  const rowsOf = (org: string) =>
    queryRows<{ id: string; url: string; active: boolean; event_types: string[] }>(
      pgx.admin,
      sql`select id::text, url, active, event_types from webhook_endpoints where org_id = ${org}::uuid order by created_at`,
    );
  const kinds = (org: string) =>
    queryRows<{ kind: string; user_id: string }>(
      pgx.admin,
      sql`select kind, user_id::text from webhook_endpoint_events where org_id = ${org}::uuid order by occurred_at`,
    );

  it("A's admin creates an endpoint: A's row, its created event by A's user, the URL as href, the secret in the vault only", async () => {
    const { a, b, pa } = await tenants();
    const r = await create(pa, "https://Hooks.A-Customer.io/in?token=tok-1");
    expect(r.status).toBe(201);
    const made = CreatedWebhookEndpoint.parse(JSON.parse(r.text));
    expect(await rowsOf(a.org)).toEqual([
      {
        id: made.endpoint.id,
        url: "https://hooks.a-customer.io/in?token=tok-1",
        active: true,
        event_types: ["action.execution"],
      },
    ]);
    expect(await kinds(a.org)).toEqual([{ kind: "created", user_id: pa.user }]);
    expect(await rowsOf(b.org)).toEqual([]);
    // the secret is in no endpoint row and no event, in clear or as part of the URL
    const dump = JSON.stringify([
      await queryRows(pgx.admin, sql`select * from webhook_endpoints`),
      await queryRows(pgx.admin, sql`select * from webhook_endpoint_events`),
    ]);
    expect(dump).not.toContain(made.secret);
    const vault = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from pii_values where org_id = ${a.org}::uuid and kind = 'webhook_secret'`,
    );
    expect(vault[0]?.n).toBe(1);
  });

  it("the list is A's only, in full for an admin and host only for a viewer; B sees none of A's", async () => {
    const { a, pa, pb } = await tenants();
    expect((await create(pa, "https://hooks.a-customer.io/in?token=tok-2")).status).toBe(201);
    const viewer = await signIn(a, "viewer");
    const seen = WebhookEndpointList.parse(await (await call(viewer, "GET", LIST)).json());
    expect(seen.endpoints.map((e) => e.url)).toEqual(["https://hooks.a-customer.io"]);
    const full = WebhookEndpointList.parse(await (await call(pa, "GET", LIST)).json());
    expect(full.endpoints.map((e) => e.url)).toEqual([
      "https://hooks.a-customer.io/in?token=tok-2",
    ]);
    const other = WebhookEndpointList.parse(await (await call(pb, "GET", LIST)).json());
    expect(other.endpoints).toEqual([]);
  });

  it("a viewer cannot create, and nothing is written", async () => {
    const { a } = await tenants();
    const viewer = await signIn(a, "viewer");
    expect((await create(viewer, "https://hooks.a-customer.io/x")).status).toBe(403);
    expect(await rowsOf(a.org)).toEqual([]);
  });

  it("a demotion between the session read and the write is refused by the database as WebhookRoleRefused, and nothing is written", async () => {
    const { a, pa } = await tenants();
    const store = dbWebhookStore(pgx.app, kekFromBytes(Buffer.alloc(32, 7)));
    const made = await store.create(a.org, pa.user, "https://hooks.a-customer.io/z", [
      "action.execution",
    ]);
    await pgx.admin.execute(sql`update users set role = 'viewer' where id = ${pa.user}::uuid`);
    await expect(
      store.create(a.org, pa.user, "https://hooks.a-customer.io/z2", ["action.execution"]),
    ).rejects.toBeInstanceOf(WebhookRoleRefused);
    await expect(store.setActive(a.org, pa.user, made.endpoint.id, false)).rejects.toBeInstanceOf(
      WebhookRoleRefused,
    );
    const rows = await rowsOf(a.org);
    expect(rows.map((r) => [r.id, r.active])).toEqual([[made.endpoint.id, true]]);
  });

  it("state switches off with the reason person and on again; B cannot touch A's endpoint", async () => {
    const { a, pa, pb } = await tenants();
    const made = CreatedWebhookEndpoint.parse(
      JSON.parse((await create(pa, "https://hooks.a-customer.io/y")).text),
    );
    const path = `${LIST}/${made.endpoint.id}/state`;
    const off = await call(pa, "POST", path, { active: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ active: false, disabled_reason: "person" });
    expect((await call(pa, "POST", path, { active: false })).status).toBe(200); // same state again
    const on = await call(pa, "POST", path, { active: true });
    expect(await on.json()).toMatchObject({ active: true, disabled_reason: null });
    expect((await kinds(a.org)).map((k) => k.kind)).toEqual([
      "created",
      "deactivated",
      "activated",
    ]);

    const foreign = await call(pb, "POST", path, { active: false });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ code: "not_found" });
    expect((await rowsOf(a.org))[0]?.active).toBe(true);
    expect(
      (await call(pb, "POST", `${LIST}/${randomUUID()}/state`, { active: false })).status,
    ).toBe(404);
  });

  it("the sixth active endpoint is 409 too_many_endpoints and writes nothing; switching one off makes room", async () => {
    const { a, pa } = await tenants();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await create(pa, `https://hooks.a-customer.io/e${String(i)}`);
      expect(r.status).toBe(201);
      ids.push(CreatedWebhookEndpoint.parse(JSON.parse(r.text)).endpoint.id);
    }
    const sixth = await create(pa, "https://hooks.a-customer.io/e5");
    expect(sixth.status).toBe(409);
    expect(JSON.parse(sixth.text)).toMatchObject({ code: "too_many_endpoints" });
    expect(await rowsOf(a.org)).toHaveLength(5);
    const vault = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from pii_values where org_id = ${a.org}::uuid and kind = 'webhook_secret'`,
    );
    expect(vault[0]?.n).toBe(5); // the refused create left no secret behind

    const first = ids[0] ?? "";
    expect((await call(pa, "POST", `${LIST}/${first}/state`, { active: false })).status).toBe(200);
    expect((await create(pa, "https://hooks.a-customer.io/e5")).status).toBe(201);
    const r = await call(pa, "POST", `${LIST}/${first}/state`, { active: true });
    expect(r.status).toBe(409);
  });
});

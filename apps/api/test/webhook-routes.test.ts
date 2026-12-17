// ADR-028 §2.1, §2.6 (api-spec §4.19, the first PR of step 6: list, create, state). PGlite with all
// migrations for the real session, key and CSRF checks; the store is a recording stand-in (the
// database half is `webhook-routes.pg.test.ts`). Two orgs (A, B): the org and the user come from the
// session only (hard rule 2).
import { randomUUID } from "node:crypto";
import {
  CreatedWebhookEndpoint,
  WebhookEndpointList,
  WebhookSecret,
} from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import {
  type StoredWebhookEndpoint,
  TooManyWebhookEndpoints,
  WebhookRoleRefused,
  type WebhookStore,
} from "../src/routes/webhooks.js";
import { PEPPER, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const LIST = "/v1/webhooks/endpoints";
const URL_A = "https://hooks.a-customer.io/in?token=top-secret-token";
const SECRET_VALUE = `whsec_${"A".repeat(42)}A=`;

/** Recording stand-in: what was asked of it for which org and user. */
class FakeStore implements WebhookStore {
  rows = new Map<string, StoredWebhookEndpoint[]>();
  calls: string[] = [];
  full = false;
  roleRefused = false;
  list(orgId: string) {
    this.calls.push(`list:${orgId}`);
    return Promise.resolve(this.rows.get(orgId) ?? []);
  }
  create(orgId: string, userId: string, url: string, eventTypes: readonly string[]) {
    this.calls.push(`create:${orgId}:${userId}:${url}:${eventTypes.join(",")}`);
    if (this.roleRefused) return Promise.reject(new WebhookRoleRefused());
    if (this.full) return Promise.reject(new TooManyWebhookEndpoints());
    const endpoint: StoredWebhookEndpoint = {
      id: randomUUID(),
      url,
      eventTypes,
      active: true,
      disabledReason: null,
      createdAt: new Date("2026-12-17T10:00:00.000Z"),
    };
    this.rows.set(orgId, [endpoint, ...(this.rows.get(orgId) ?? [])]);
    return Promise.resolve({ endpoint, secret: SECRET_VALUE });
  }
  deliveries() {
    return Promise.resolve([]);
  }
  ping() {
    return Promise.resolve(null);
  }
  resend() {
    return Promise.resolve(null);
  }
  setActive(orgId: string, userId: string, id: string, active: boolean) {
    this.calls.push(`state:${orgId}:${userId}:${id}:${String(active)}`);
    if (this.roleRefused) return Promise.reject(new WebhookRoleRefused());
    if (this.full && active) return Promise.reject(new TooManyWebhookEndpoints());
    const list = this.rows.get(orgId) ?? [];
    const at = list.findIndex((e) => e.id === id);
    const found = list[at];
    if (found === undefined) return Promise.resolve(null);
    const next: StoredWebhookEndpoint = {
      ...found,
      active,
      disabledReason: active ? null : "person",
    };
    list[at] = next;
    return Promise.resolve(next);
  }
}

let t: Awaited<ReturnType<typeof setupActions>>;
let store: FakeStore;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  t = await setupActions();
  store = new FakeStore();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SECRET },
    webhooks: store,
    logger: { error: () => undefined },
  });
});
afterEach(async () => {
  await t.client.close();
});

interface Person {
  cookie: string;
  csrf: string;
  userId: string;
  orgId: string;
}
type Role = "viewer" | "approver" | "admin" | "owner";
async function signIn(org: string, name: string, role: Role = "admin"): Promise<Person> {
  const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
  const { secret, secretHash } = newSessionSecret();
  await t.db.execute(
    sql`insert into people (id, email) values (${person}::uuid, ${`${name}@example.com`})`,
  );
  await t.db.execute(
    sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid, ${role})`,
  );
  await t.db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
  return {
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    userId: user,
    orgId: org,
  };
}

const send = (p: Person, method: string, path: string, body?: unknown, csrf = true) =>
  app.request(path, {
    method,
    headers: {
      Cookie: p.cookie,
      ...(csrf ? { "X-CSRF-Token": p.csrf } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const problem = async (r: Response) =>
  (await r.json()) as { code: string; required_role?: string; errors?: { path: string }[] };
const create = (p: Person, over: Record<string, unknown> = {}) =>
  send(p, "POST", LIST, { url: URL_A, event_types: ["action.execution"], ...over });

describe("who may call (spec §6.1)", () => {
  it("nobody without a session; a key is never enough; the CSRF header is asked on every method", async () => {
    expect((await app.request(LIST)).status).toBe(401);
    const agent = await t.agentKey(t.A);
    const human = await t.humanKey(t.A);
    for (const [key, code] of [
      [agent, "wrong_principal_kind"],
      [human, "session_required"],
    ] as const) {
      const r = await app.request(LIST, { headers: { Authorization: `Bearer ${key}` } });
      expect(r.status).toBe(403);
      expect((await problem(r)).code).toBe(code);
    }
    const p = await signIn(t.A.org, "ann");
    for (const [method, path] of [
      ["GET", LIST],
      ["POST", LIST],
      ["POST", `${LIST}/${randomUUID()}/state`],
    ] as const) {
      const r = await send(p, method, path, method === "GET" ? undefined : {}, false);
      expect(r.status).toBe(403);
      expect((await problem(r)).code).toBe("csrf_failed");
    }
    expect(store.calls).toEqual([]);
  });
});

describe("a role the database refuses after the session was read", () => {
  it("create and state answer 403 insufficient_role, never 500", async () => {
    const admin = await signIn(t.A.org, "ann");
    store.roleRefused = true;
    for (const [path, body] of [
      [LIST, { url: "https://hooks.a-customer.io/x", event_types: ["action.execution"] }],
      [`${LIST}/${randomUUID()}/state`, { active: false }],
    ] as const) {
      const r = await send(admin, "POST", path, body);
      expect(r.status).toBe(403);
      const p = await problem(r);
      expect(p.code).toBe("insufficient_role");
      expect(p).toMatchObject({ required_role: "admin" });
    }
  });
});

describe("the list", () => {
  it("shows A's endpoints in full to an admin and the scheme and host only to a viewer or approver; B's are not A's", async () => {
    const admin = await signIn(t.A.org, "ann");
    expect((await create(admin)).status).toBe(201);
    const adminB = await signIn(t.B.org, "bob");
    expect((await create(adminB, { url: "https://hooks.b-customer.io/x" })).status).toBe(201);

    const full = WebhookEndpointList.parse(await (await send(admin, "GET", LIST)).json());
    expect(full.endpoints.map((e) => e.url)).toEqual([URL_A]);
    for (const role of ["viewer", "approver"] as const) {
      const p = await signIn(t.A.org, role, role);
      const r = await send(p, "GET", LIST);
      expect(r.status).toBe(200);
      const seen = WebhookEndpointList.parse(await r.json());
      expect(seen.endpoints.map((e) => e.url)).toEqual(["https://hooks.a-customer.io"]);
      expect(JSON.stringify(seen)).not.toContain("top-secret-token");
      expect(JSON.stringify(seen)).not.toContain("whsec_");
    }
    expect(
      store.calls.filter((c) => c.startsWith("list:")).every((c) => c === `list:${t.A.org}`),
    ).toBe(true);
  });

  it("refuses a query it does not know", async () => {
    const p = await signIn(t.A.org, "ann");
    expect((await send(p, "GET", `${LIST}?org_id=${t.B.org}`)).status).toBe(400);
  });
});

describe("create", () => {
  it("is 201 with the secret once, no-store, and the org and user of the session", async () => {
    const p = await signIn(t.A.org, "ann", "owner");
    const r = await create(p, { event_types: ["action.execution", "kill_switch.changed"] });
    expect(r.status).toBe(201);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const made = CreatedWebhookEndpoint.parse(await r.json());
    expect(WebhookSecret.safeParse(made.secret).success).toBe(true);
    expect(made.endpoint.url).toBe(URL_A);
    expect(store.calls).toEqual([
      `create:${t.A.org}:${p.userId}:${URL_A}:action.execution,kill_switch.changed`,
    ]);
    // never again: the list holds no secret
    const later = await (await send(p, "GET", LIST)).text();
    expect(later).not.toContain("whsec_");
  });

  it("a viewer and an approver are 403 insufficient_role naming admin, before the body is read", async () => {
    for (const role of ["viewer", "approver"] as const) {
      const p = await signIn(t.A.org, role, role);
      const r = await send(p, "POST", LIST, { not: "even valid" });
      expect(r.status).toBe(403);
      expect(await problem(r)).toMatchObject({ code: "insufficient_role", required_role: "admin" });
    }
    expect(store.calls).toEqual([]);
  });

  it("refuses a URL that is not allowed with errors[].path url, and stores nothing", async () => {
    const p = await signIn(t.A.org, "ann");
    for (const url of [
      "http://hooks.a.io/x",
      "https://127.1/",
      "https://u:p@a.io/x",
      "https://a.io:8443/",
      "https://a.test/x",
    ]) {
      const r = await create(p, { url });
      expect(r.status).toBe(400);
      const body = await problem(r);
      expect(body.code).toBe("validation_failed");
      expect(body.errors?.map((e) => e.path)).toEqual(["$.url"]);
      expect(JSON.stringify(body)).not.toContain(url);
    }
    expect(store.calls).toEqual([]);
  });

  it("refuses event types out of the closed set, a repeat, an empty list and any other field", async () => {
    const p = await signIn(t.A.org, "ann");
    for (const over of [
      { event_types: ["*"] },
      { event_types: ["webhook.ping"] },
      { event_types: ["action.unknown"] },
      { event_types: ["action.execution", "action.execution"] },
      { event_types: [] },
      { org_id: t.B.org },
    ])
      expect((await create(p, over)).status).toBe(400);
    expect(store.calls).toEqual([]);
  });

  it("a sixth active endpoint or a 51st row is 409 too_many_endpoints", async () => {
    const p = await signIn(t.A.org, "ann");
    store.full = true;
    const r = await create(p);
    expect(r.status).toBe(409);
    expect((await problem(r)).code).toBe("too_many_endpoints");
  });
});

describe("state", () => {
  it("switches off and on, answers the endpoint, and is the session's org only", async () => {
    const pa = await signIn(t.A.org, "ann");
    const made = CreatedWebhookEndpoint.parse(await (await create(pa)).json());
    const id = made.endpoint.id;
    const off = await send(pa, "POST", `${LIST}/${id}/state`, { active: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ id, active: false, disabled_reason: "person" });
    const on = await send(pa, "POST", `${LIST}/${id}/state`, { active: true });
    expect(await on.json()).toMatchObject({ id, active: true, disabled_reason: null });

    // B's admin cannot see or change A's endpoint: the same 404 as an unknown id
    const pb = await signIn(t.B.org, "bob");
    for (const other of [id, randomUUID(), "not-a-uuid"]) {
      const r = await send(pb, "POST", `${LIST}/${other}/state`, { active: false });
      expect(r.status).toBe(404);
      expect((await problem(r)).code).toBe("not_found");
    }
  });

  it("a viewer and an approver are 403, and a body with another field is 400", async () => {
    const pa = await signIn(t.A.org, "ann");
    const id = CreatedWebhookEndpoint.parse(await (await create(pa)).json()).endpoint.id;
    store.calls.length = 0;
    for (const role of ["viewer", "approver"] as const) {
      const p = await signIn(t.A.org, role, role);
      expect((await send(p, "POST", `${LIST}/${id}/state`, { active: false })).status).toBe(403);
    }
    expect(
      (await send(pa, "POST", `${LIST}/${id}/state`, { active: false, url: "https://x.io" }))
        .status,
    ).toBe(400);
    expect(store.calls).toEqual([]);
  });

  it("switching a sixth endpoint on is 409 too_many_endpoints", async () => {
    const pa = await signIn(t.A.org, "ann");
    const id = CreatedWebhookEndpoint.parse(await (await create(pa)).json()).endpoint.id;
    store.full = true;
    const r = await send(pa, "POST", `${LIST}/${id}/state`, { active: true });
    expect(r.status).toBe(409);
    expect((await problem(r)).code).toBe("too_many_endpoints");
  });
});

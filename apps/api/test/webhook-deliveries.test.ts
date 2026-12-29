// ADR-028 §2.5, §2.6 (api-spec §4.19, the second PR of step 6: deliveries, test, resend). PGlite with
// all migrations for the real session, CSRF and limiter checks; the store is a recording stand-in
// (the database half is `webhook-deliveries.pg.test.ts`). Two orgs (A, B): the org and the user come
// from the session only (hard rule 2).
import { randomUUID } from "node:crypto";
import { WebhookDelivery, WebhookDeliveryList } from "@levyrail/contracts/api";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { webhookDeps } from "../src/main.js";
import {
  type StoredWebhookDelivery,
  WebhookEndpointInactive,
  type WebhookDeliveryStore,
  WebhookRoleRefused,
  type WebhookStore,
} from "../src/routes/webhooks.js";
import { PEPPER, setupActions } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const LIST = "/v1/webhooks/deliveries";
const EP = "/v1/webhooks/endpoints";
const T0 = Date.parse("2026-12-17T10:00:00.000Z");
const eventId = (n: number) => `execution:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const at = (ms: number) => new Date(ms).toISOString().replace("Z", "000Z");
const delivery = (n: number, over: Partial<StoredWebhookDelivery> = {}): StoredWebhookDelivery => ({
  eventId: eventId(n),
  eventType: "action.execution",
  endpointId: EP_A,
  state: "delivered",
  attempt: 1,
  lastStatus: 200,
  error: null,
  occurredAt: new Date(T0 - n * 1000),
  cursor: { at: at(T0 - n * 1000), eventId: eventId(n), endpointId: EP_A },
  nextAttemptAt: null,
  ...over,
});

const EP_A = "11111111-1111-4111-8111-111111111111";
const EP_B = "22222222-2222-4222-8222-222222222222";

class FakeStore implements WebhookStore, WebhookDeliveryStore {
  calls: string[] = [];
  rows: StoredWebhookDelivery[] = [];
  endpoints = new Map<string, string[]>([]); // org -> endpoint ids
  inactive = false;
  roleRefused = false;
  resendAnswer: StoredWebhookDelivery | "not_resendable" | null = null;
  lastAfter: unknown = null;
  list(orgId: string) {
    this.calls.push(`list:${orgId}`);
    return Promise.resolve(
      (this.endpoints.get(orgId) ?? []).map((id) => ({
        id,
        url: "https://h.example.io/",
        eventTypes: ["action.execution"],
        active: true,
        disabledReason: null,
        createdAt: new Date(T0),
      })),
    );
  }
  create() {
    return Promise.reject(new Error("not used"));
  }
  setActive() {
    return Promise.reject(new Error("not used"));
  }
  deliveries(orgId: string, q: Parameters<WebhookDeliveryStore["deliveries"]>[1]) {
    this.calls.push(
      `deliveries:${orgId}:${q.endpointId ?? "-"}:${q.state ?? "-"}:${String(q.limit)}`,
    );
    this.lastAfter = q.after;
    const start =
      q.after === null
        ? 0
        : this.rows.findIndex(
            (r) => r.eventId === q.after?.eventId && r.endpointId === q.after.endpointId,
          ) + 1;
    return Promise.resolve(this.rows.slice(start, start + q.limit));
  }
  ping(orgId: string, userId: string, endpointId: string) {
    this.calls.push(`ping:${orgId}:${userId}:${endpointId}`);
    if (this.roleRefused) return Promise.reject(new WebhookRoleRefused());
    if (this.inactive) return Promise.reject(new WebhookEndpointInactive());
    if (!(this.endpoints.get(orgId) ?? []).includes(endpointId)) return Promise.resolve(null);
    return Promise.resolve(
      delivery(90, {
        eventId: "ping:00000000-0000-4000-8000-000000000090",
        eventType: "webhook.ping",
        endpointId,
        state: "pending",
        attempt: 0,
        lastStatus: null,
        nextAttemptAt: new Date(T0 + 1000),
      }),
    );
  }
  resend(orgId: string, userId: string, event: string, endpointId: string) {
    this.calls.push(`resend:${orgId}:${userId}:${event}:${endpointId}`);
    if (this.roleRefused) return Promise.reject(new WebhookRoleRefused());
    return Promise.resolve(this.resendAnswer);
  }
}

let t: Awaited<ReturnType<typeof setupActions>>;
let store: FakeStore;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  t = await setupActions();
  store = new FakeStore();
  store.endpoints.set(t.A.org, [EP_A]);
  store.endpoints.set(t.B.org, [EP_B]);
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SECRET },
    webhooks: store,
    webhookDeliveries: store,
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
const ping = (p: Person, id = EP_A) => send(p, "POST", `${EP}/${id}/test`);
const resend = (p: Person, event = eventId(1), endpoint = EP_A) =>
  send(p, "POST", `/v1/webhooks/deliveries/${encodeURIComponent(event)}/resend`, {
    endpoint_id: endpoint,
  });

describe("who may call (spec §6.1)", () => {
  it("nobody without a session; a key is never enough; the list needs no CSRF, test and resend do", async () => {
    expect((await app.request(LIST)).status).toBe(401);
    const agent = await t.agentKey(t.A);
    const human = await t.humanKey(t.A);
    for (const [key, code] of [
      [agent, "wrong_principal_kind"],
      [human, "session_required"],
    ] as const) {
      const r = await app.request(LIST, { headers: { Authorization: `Bearer ${key}` } });
      expect([r.status, (await problem(r)).code]).toEqual([403, code]);
    }
    const p = await signIn(t.A.org, "ann");
    expect((await send(p, "GET", LIST, undefined, false)).status).toBe(200);
    for (const path of [`${EP}/${EP_A}/test`, `/v1/webhooks/deliveries/${eventId(1)}/resend`]) {
      const r = await send(p, "POST", path, {}, false);
      expect([r.status, (await problem(r)).code]).toEqual([403, "csrf_failed"]);
    }
    expect(store.calls.filter((c) => c.startsWith("ping") || c.startsWith("resend"))).toEqual([]);
  });

  it("a viewer and an approver read the list but cannot test or resend; a refusal does not use the limit", async () => {
    const viewer = await signIn(t.A.org, "vic", "viewer");
    const approver = await signIn(t.A.org, "app", "approver");
    const admin = await signIn(t.A.org, "ann");
    expect((await send(viewer, "GET", LIST)).status).toBe(200);
    expect((await send(approver, "GET", LIST)).status).toBe(200);
    for (let i = 0; i < 12; i++) {
      for (const p of [viewer, approver]) {
        for (const r of [await ping(p), await resend(p)]) {
          expect(r.status).toBe(403);
          expect(await problem(r)).toMatchObject({
            code: "insufficient_role",
            required_role: "admin",
          });
        }
      }
    }
    expect(store.calls.filter((c) => c.startsWith("ping") || c.startsWith("resend"))).toEqual([]);
    // 48 refusals above did not take a single unit of the admin's 10 a minute.
    for (let i = 0; i < 10; i++) expect((await ping(admin)).status).toBe(202);
  });
});

describe("the list", () => {
  it("shows the contract's fields only, maps an unknown error to other and hides a claimed lease", async () => {
    store.rows = [
      delivery(1, { state: "pending", attempt: 0, lastStatus: null, nextAttemptAt: new Date(T0) }),
      delivery(2, { state: "claimed", nextAttemptAt: new Date(T0) }),
      delivery(3, { state: "failed", lastStatus: 410, error: "some older free text" }),
      delivery(4, { state: "retry", error: "destination_refused", nextAttemptAt: new Date(T0) }),
    ];
    const r = await send(await signIn(t.A.org, "ann"), "GET", LIST);
    const body = WebhookDeliveryList.parse(await r.json());
    expect(body.next_cursor).toBeNull();
    expect(body.data.map((d) => [d.state, d.error, d.next_attempt_at !== null])).toEqual([
      ["pending", null, true],
      ["claimed", null, false],
      ["failed", "other", false],
      ["retry", "destination_refused", true],
    ]);
    expect(JSON.stringify(body)).not.toContain("some older free text");
    for (const d of body.data)
      expect(Object.keys(d).sort()).toEqual(Object.keys(WebhookDelivery.shape).sort());
  });

  it("pages with limit and cursor: one more row is asked for, the cursor names the last row shown", async () => {
    // The microseconds of the stored time travel in the cursor unchanged.
    store.rows = [1, 2, 3, 4, 5].map((n) => {
      const d = delivery(n);
      return { ...d, cursor: { ...d.cursor, at: d.cursor.at.replace("000Z", "123Z") } };
    });
    const p = await signIn(t.A.org, "ann");
    const first = WebhookDeliveryList.parse(await (await send(p, "GET", `${LIST}?limit=2`)).json());
    expect(first.data.map((d) => d.event_id)).toEqual([eventId(1), eventId(2)]);
    expect(first.next_cursor).not.toBeNull();
    expect(store.calls.at(-1)).toMatch(/:3$/);
    const next = WebhookDeliveryList.parse(
      await (await send(p, "GET", `${LIST}?limit=2&cursor=${first.next_cursor ?? ""}`)).json(),
    );
    expect(next.data.map((d) => d.event_id)).toEqual([eventId(3), eventId(4)]);
    expect(store.lastAfter).toEqual(store.rows[1]?.cursor);
    expect(JSON.stringify(store.lastAfter)).toContain("123Z");
    const last = WebhookDeliveryList.parse(
      await (await send(p, "GET", `${LIST}?limit=2&cursor=${next.next_cursor ?? ""}`)).json(),
    );
    expect(last.data.map((d) => d.event_id)).toEqual([eventId(5)]);
    expect(last.next_cursor).toBeNull();
  });

  it("a page of 100 (the most the database gives) probes for one more row, so the cursor is exact", async () => {
    store.rows = Array.from({ length: 101 }, (_, i) => delivery(i + 1));
    const p = await signIn(t.A.org, "ann");
    const first = WebhookDeliveryList.parse(
      await (await send(p, "GET", `${LIST}?limit=100`)).json(),
    );
    expect(first.data).toHaveLength(100);
    expect(first.next_cursor).not.toBeNull();
    expect(store.calls.filter((c) => c.startsWith("deliveries"))).toEqual([
      `deliveries:${t.A.org}:-:-:100`,
      `deliveries:${t.A.org}:-:-:1`,
    ]);
    store.rows = store.rows.slice(0, 100);
    const exact = WebhookDeliveryList.parse(
      await (await send(p, "GET", `${LIST}?limit=100`)).json(),
    );
    expect(exact.data).toHaveLength(100);
    expect(exact.next_cursor).toBeNull();
  });

  it("refuses a bad cursor, limit, state, repeated or unknown query parameter, and writes nothing", async () => {
    const p = await signIn(t.A.org, "ann");
    for (const q of [
      "cursor=%25%25",
      `cursor=${Buffer.from("[1,2,3]").toString("base64url")}`,
      "limit=0",
      "limit=101",
      "limit=1.5",
      "state=sent",
      "endpoint_id=not-a-uuid",
      "state=failed&state=unknown",
      "nope=1",
    ]) {
      const r = await send(p, "GET", `${LIST}?${q}`);
      expect([q, r.status, (await problem(r)).code]).toEqual([q, 400, "validation_failed"]);
    }
    expect(store.calls.filter((c) => c.startsWith("deliveries"))).toEqual([]);
  });

  it("an endpoint of another org is the generic 404 and nothing is read; B sees B's rows, A's id is B's 404", async () => {
    const a = await signIn(t.A.org, "ann");
    const b = await signIn(t.B.org, "bob");
    const r = await send(b, "GET", `${LIST}?endpoint_id=${EP_A}`);
    expect([r.status, (await problem(r)).code]).toEqual([404, "not_found"]);
    expect(store.calls.some((c) => c.startsWith(`deliveries:${t.B.org}`))).toBe(false);
    expect(
      (await send(a, "GET", `${LIST}?endpoint_id=${EP_A.toUpperCase()}&state=failed`)).status,
    ).toBe(200);
    expect(store.calls.at(-1)).toBe(`deliveries:${t.A.org}:${EP_A}:failed:26`);
  });
});

describe("test", () => {
  it("queues one ping and answers 202 with the pending delivery, for the session's org and user", async () => {
    const p = await signIn(t.A.org, "ann");
    const r = await ping(p);
    expect(r.status).toBe(202);
    const d = WebhookDelivery.parse(await r.json());
    expect(d).toMatchObject({
      type: "webhook.ping",
      state: "pending",
      endpoint_id: EP_A,
      error: null,
    });
    expect(d.next_attempt_at).not.toBeNull();
    expect(store.calls).toEqual([`ping:${t.A.org}:${p.userId}:${EP_A}`]);
  });

  it("a switched-off endpoint is 409 endpoint_inactive; another org's, an unknown and a malformed id are the same 404", async () => {
    const a = await signIn(t.A.org, "ann");
    store.inactive = true;
    const off = await ping(a);
    expect([off.status, (await problem(off)).code]).toEqual([409, "endpoint_inactive"]);
    store.inactive = false;
    for (const id of [EP_B, randomUUID(), "not-a-uuid"]) {
      const r = await ping(a, id);
      expect([id, r.status, (await problem(r)).code]).toEqual([id, 404, "not_found"]);
    }
  });

  it("a role the database refuses after the session was read is 403, not 500", async () => {
    store.roleRefused = true;
    const r = await ping(await signIn(t.A.org, "ann"));
    expect([r.status, (await problem(r)).code]).toEqual([403, "insufficient_role"]);
  });
});

describe("resend", () => {
  it("answers 202 with the pending delivery; the event id may be sent with its colon encoded or not", async () => {
    store.resendAnswer = delivery(1, { state: "pending", attempt: 0, nextAttemptAt: new Date(T0) });
    const p = await signIn(t.A.org, "ann");
    expect((await resend(p)).status).toBe(202);
    const raw = await send(p, "POST", `/v1/webhooks/deliveries/${eventId(1)}/resend`, {
      endpoint_id: EP_A,
    });
    expect(raw.status).toBe(202);
    expect(store.calls).toEqual([
      `resend:${t.A.org}:${p.userId}:${eventId(1)}:${EP_A}`,
      `resend:${t.A.org}:${p.userId}:${eventId(1)}:${EP_A}`,
    ]);
  });

  it("a state that is not failed or unknown, or a lost race, is 409 delivery_not_resendable; no pair is the generic 404", async () => {
    const p = await signIn(t.A.org, "ann");
    store.resendAnswer = "not_resendable";
    const no = await resend(p);
    expect([no.status, (await problem(no)).code]).toEqual([409, "delivery_not_resendable"]);
    store.resendAnswer = null;
    const none = await resend(p);
    expect([none.status, (await problem(none)).code]).toEqual([404, "not_found"]);
    const bad = await resend(p, "execution:nope");
    expect([bad.status, (await problem(bad)).code]).toEqual([404, "not_found"]);
  });

  it("the body is exactly { endpoint_id }: a missing, malformed or extra field is 400 and nothing is queued", async () => {
    const p = await signIn(t.A.org, "ann");
    for (const body of [{}, { endpoint_id: "x" }, { endpoint_id: EP_A, org_id: t.B.org }]) {
      const r = await send(p, "POST", `/v1/webhooks/deliveries/${eventId(1)}/resend`, body);
      expect([r.status, (await problem(r)).code]).toEqual([400, "validation_failed"]);
    }
    expect(store.calls).toEqual([]);
  });
});

describe("the limit shared by test and resend (10 a minute per org)", () => {
  it("the 11th is 429 with Retry-After, whichever of the two it is; B is not affected", async () => {
    store.resendAnswer = delivery(1, { state: "pending", attempt: 0, nextAttemptAt: new Date(T0) });
    const a = await signIn(t.A.org, "ann");
    const b = await signIn(t.B.org, "bob");
    await awaitSafeWindow();
    for (let i = 0; i < 10; i++)
      expect((await (i % 2 === 0 ? ping(a) : resend(a))).status).toBe(202);
    for (const r of [await ping(a), await resend(a)]) {
      expect(r.status).toBe(429);
      expect(r.headers.get("Retry-After")).toMatch(/^\d+$/);
      expect((await problem(r)).code).toBe("rate_limited");
    }
    expect(store.calls.filter((c) => c.startsWith("ping") || c.startsWith("resend"))).toHaveLength(
      10,
    );
    expect((await ping(b, EP_B)).status).toBe(202);
  });

  it("a limiter that cannot be read is 503 and nothing is queued", async () => {
    const a = await signIn(t.A.org, "ann");
    await t.db.execute(sql`drop function rate_limit_hit(text, integer, integer)`);
    for (const r of [await ping(a), await resend(a)]) {
      expect([r.status, (await problem(r)).code]).toEqual([503, "service_unavailable"]);
      // The contract: every 503 but the kill switch's carries Retry-After (seconds).
      expect(r.headers.get("Retry-After")).toBe("30");
    }
    expect(store.calls).toEqual([]);
  });
});

describe("start-up: the deliveries half is given with the endpoints half", () => {
  it("a usable LEVYRAIL_PII_KEK gives both slots the same store; none gives neither", () => {
    const some = webhookDeps({} as unknown as Db, {
      LEVYRAIL_PII_KEK: Buffer.alloc(32, 0x21).toString("base64"),
    });
    expect(some.webhooks).toBeDefined();
    expect(some.webhookDeliveries).toBe(some.webhooks);
    expect(webhookDeps({} as unknown as Db, {})).toEqual({});
  });
});

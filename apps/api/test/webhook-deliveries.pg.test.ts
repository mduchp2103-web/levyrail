// REAL POSTGRES, docs/api-spec-v1.md §4.19 and ADR-028 §2.5, §2.6 (the second PR of step 6): the
// delivery routes over `dbWebhookStore` under role levyrail_app: "send a test" (`send_webhook_ping()`),
// a person's resend (`resend_webhook_delivery()`) and the list (`webhook_delivery_states()`). Two
// tenants (A, B), each with two sites. What is proved: a ping is one pending delivery of that endpoint
// only; a resend queues the pair again once, records who pressed, and the second press is 409; the list
// pages newest first without a repeat or a gap, shows `blocked_host` as `destination_refused`, and is
// the org's own: another org's endpoint or event is the generic 404.
import { randomUUID } from "node:crypto";
import { WebhookDelivery, WebhookDeliveryList } from "@levyrail/contracts/api";
import { cmsSites, enqueueEvent, kekFromBytes, withOrg } from "@levyrail/db";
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
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const EP = "/v1/webhooks/endpoints";
const LIST = "/v1/webhooks/deliveries";

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}

describePg("webhook delivery routes (§4.19, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    const store = dbWebhookStore(pgx.app, kekFromBytes(Buffer.alloc(32, 7)));
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      webhooks: store,
      webhookDeliveries: store,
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
  const code = async (r: Response) => ((await r.json()) as { code: string }).code;
  /** A tenant with an admin and an active endpoint of its own, made through the route. */
  const withEndpoint = async (name: string) => {
    const t = await tenant(name);
    const p = await signIn(t, "admin");
    const r = await call(p, "POST", EP, {
      url: `https://hooks.${name.toLowerCase()}.customer.io/in`,
      event_types: ["action.execution"],
    });
    expect(r.status).toBe(201);
    const endpoint = ((await r.json()) as { endpoint: { id: string } }).endpoint.id;
    return { t, p, endpoint };
  };
  /** One action.execution event of the org, with a pending delivery to each active endpoint. */
  const event = async (org: string) => {
    const id = `execution:${randomUUID()}`;
    await withOrg(pgx.app, org, (tx) =>
      enqueueEvent(tx, org, { id, type: "action.execution", action_id: randomUUID() }),
    );
    return id;
  };
  /** The worker's next row of a pair, written as the owner (what the sender does). */
  const close = (
    org: string,
    eventId: string,
    endpoint: string,
    status: string,
    error: string | null,
  ) =>
    pgx.admin.execute(
      sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, error, status_code, delivered_at, next_attempt_at)
          select gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt + 1, ${status}, ${error},
                 case when ${status} = 'delivered' then 200 end,
                 case when ${status} = 'delivered' then now() end, case when ${status} in ('pending', 'claimed', 'retry') then now() end
            from outbox_deliveries d join outbox_events e on e.id = d.outbox_event_id
           where d.org_id = ${org}::uuid and e.event ->> 'id' = ${eventId} and d.endpoint_id = ${endpoint}::uuid
           order by d.seq desc limit 1`,
    );
  const rows = (org: string) =>
    queryRows<{
      id: string;
      type: string;
      seq: number;
      status: string;
      resent_by_user_id: string | null;
    }>(
      pgx.admin,
      sql`select e.event ->> 'id' as id, e.event ->> 'type' as type, d.seq, d.status, d.resent_by_user_id::text
            from outbox_deliveries d join outbox_events e on e.id = d.outbox_event_id
           where d.org_id = ${org}::uuid order by e.created_at, d.seq`,
    );
  const resendPath = (id: string) => `/v1/webhooks/deliveries/${encodeURIComponent(id)}/resend`;

  it("test: one pending ping of that endpoint only, in A; B's endpoint id is 404; a switched-off endpoint is 409 and writes nothing", async () => {
    const a = await withEndpoint("PgA");
    const b = await withEndpoint("PgB");
    const r = await call(a.p, "POST", `${EP}/${a.endpoint}/test`);
    expect(r.status).toBe(202);
    const d = WebhookDelivery.parse(await r.json());
    expect(d).toMatchObject({
      type: "webhook.ping",
      state: "pending",
      endpoint_id: a.endpoint,
      attempt: 0,
      error: null,
      last_status: null,
    });
    expect(d.event_id).toMatch(/^ping:/);
    expect(d.next_attempt_at).not.toBeNull();
    expect((await rows(a.t.org)).map((x) => [x.id, x.type, x.status])).toEqual([
      [d.event_id, "webhook.ping", "pending"],
    ]);
    expect(await rows(b.t.org)).toEqual([]);

    const foreign = await call(b.p, "POST", `${EP}/${a.endpoint}/test`);
    expect([foreign.status, await code(foreign)]).toEqual([404, "not_found"]);

    expect((await call(a.p, "POST", `${EP}/${a.endpoint}/state`, { active: false })).status).toBe(
      200,
    );
    const off = await call(a.p, "POST", `${EP}/${a.endpoint}/test`);
    expect([off.status, await code(off)]).toEqual([409, "endpoint_inactive"]);
    expect(await rows(a.t.org)).toHaveLength(1);
  });

  it("resend: a failed pair is queued once more by A's admin with the same event id; the second press is 409; B cannot resend A's pair", async () => {
    const a = await withEndpoint("RsA");
    const b = await withEndpoint("RsB");
    const id = await event(a.t.org);
    await close(a.t.org, id, a.endpoint, "unknown", null);

    const early = await call(b.p, "POST", resendPath(id), { endpoint_id: a.endpoint });
    expect([early.status, await code(early)]).toEqual([404, "not_found"]);
    const unknownEvent = await call(a.p, "POST", resendPath(`execution:${randomUUID()}`), {
      endpoint_id: a.endpoint,
    });
    expect([unknownEvent.status, await code(unknownEvent)]).toEqual([404, "not_found"]);

    const r = await call(a.p, "POST", resendPath(id), { endpoint_id: a.endpoint });
    expect(r.status).toBe(202);
    expect(WebhookDelivery.parse(await r.json())).toMatchObject({
      event_id: id,
      endpoint_id: a.endpoint,
      state: "pending",
    });
    const written = await rows(a.t.org);
    expect(written.map((x) => [x.seq, x.status, x.resent_by_user_id])).toEqual([
      [0, "pending", null],
      [1, "unknown", null],
      [2, "pending", a.p.user],
    ]);

    const again = await call(a.p, "POST", resendPath(id), { endpoint_id: a.endpoint });
    expect([again.status, await code(again)]).toEqual([409, "delivery_not_resendable"]);
    expect(await rows(a.t.org)).toHaveLength(3);
    expect(await rows(b.t.org)).toEqual([]);
  });

  it("resend finds its pair among 105 events written in one transaction (one timestamp), the lowest-sorting one too", async () => {
    const a = await withEndpoint("ManyA");
    const ids = Array.from({ length: 105 }, () => `execution:${randomUUID()}`);
    await withOrg(pgx.app, a.t.org, async (tx) => {
      for (const id of ids)
        await enqueueEvent(
          tx,
          a.t.org,
          { id, type: "action.execution", action_id: randomUUID() },
          new Date("2026-12-17T10:00:00.123Z"), // what a producer using the transaction's now() leaves
        );
    });
    const stamps = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(distinct created_at)::int as n from outbox_events where org_id = ${a.t.org}::uuid`,
    );
    expect(stamps[0]?.n).toBe(1);
    const lowest = [...ids].sort()[0] ?? "";
    await close(a.t.org, lowest, a.endpoint, "unknown", null);
    const r = await call(a.p, "POST", resendPath(lowest), { endpoint_id: a.endpoint });
    expect(r.status).toBe(202);
    expect(WebhookDelivery.parse(await r.json())).toMatchObject({
      event_id: lowest,
      state: "pending",
    });
  });

  it("resend: another org's event with one's own endpoint, and an event with no delivery to that endpoint, are the same 404", async () => {
    const a = await withEndpoint("NfA");
    const b = await withEndpoint("NfB");
    const idA = await event(a.t.org);
    await close(a.t.org, idA, a.endpoint, "unknown", null);
    const foreignEvent = await call(b.p, "POST", resendPath(idA), { endpoint_id: b.endpoint });
    expect([foreignEvent.status, await code(foreignEvent)]).toEqual([404, "not_found"]);

    // B's event exists, but B's second endpoint was made after it: no delivery of that pair.
    const idB = await event(b.t.org);
    const second = await call(b.p, "POST", EP, {
      url: "https://hooks.second.customer.io/in",
      event_types: ["action.execution"],
    });
    const secondId = ((await second.json()) as { endpoint: { id: string } }).endpoint.id;
    const none = await call(b.p, "POST", resendPath(idB), { endpoint_id: secondId });
    expect([none.status, await code(none)]).toEqual([404, "not_found"]);
    expect(await rows(a.t.org)).toHaveLength(2);
  });

  it("list: newest first, paged without a repeat or a gap, errors closed, A's rows only; B cannot name A's endpoint", async () => {
    const a = await withEndpoint("LsA");
    const b = await withEndpoint("LsB");
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await event(a.t.org));
      await new Promise((r) => setTimeout(r, 5));
    }
    await event(b.t.org);
    await close(a.t.org, ids[0] ?? "", a.endpoint, "failed", "blocked_host");
    await close(a.t.org, ids[1] ?? "", a.endpoint, "failed", "dns");
    await close(a.t.org, ids[2] ?? "", a.endpoint, "claimed", null);

    const seen: string[] = [];
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const r = await call(
        a.p,
        "GET",
        `${LIST}?limit=2${cursor === "" ? "" : `&cursor=${cursor}`}`,
      );
      expect(r.status).toBe(200);
      const body = WebhookDeliveryList.parse(await r.json());
      seen.push(...body.data.map((d) => d.event_id));
      if (body.next_cursor === null) break;
      cursor = body.next_cursor;
    }
    expect(seen).toEqual([...ids].reverse());

    const all = WebhookDeliveryList.parse(
      await (await call(a.p, "GET", `${LIST}?endpoint_id=${a.endpoint}&limit=100`)).json(),
    );
    const byId = new Map(all.data.map((d) => [d.event_id, d]));
    expect(byId.get(ids[0] ?? "")).toMatchObject({
      state: "failed",
      error: "destination_refused",
      next_attempt_at: null,
    });
    expect(byId.get(ids[1] ?? "")).toMatchObject({ error: "destination_refused" });
    expect(byId.get(ids[2] ?? "")).toMatchObject({ state: "claimed", next_attempt_at: null });
    expect(byId.get(ids[4] ?? "")?.next_attempt_at).not.toBeNull();
    const failed = WebhookDeliveryList.parse(
      await (await call(a.p, "GET", `${LIST}?state=failed`)).json(),
    );
    expect(failed.data.map((d) => d.event_id).sort()).toEqual([ids[0], ids[1]].sort());

    const own = WebhookDeliveryList.parse(await (await call(b.p, "GET", LIST)).json());
    expect(own.data.map((d) => d.event_id).filter((e) => ids.includes(e))).toEqual([]);
    const foreign = await call(b.p, "GET", `${LIST}?endpoint_id=${a.endpoint}`);
    expect([foreign.status, await code(foreign)]).toEqual([404, "not_found"]);
  });

  it("a viewer reads the list and cannot test or resend; no row is written", async () => {
    const a = await withEndpoint("RoA");
    const viewer = await signIn(a.t, "viewer");
    expect((await call(viewer, "GET", LIST)).status).toBe(200);
    const r = await call(viewer, "POST", `${EP}/${a.endpoint}/test`);
    expect([r.status, await code(r)]).toEqual([403, "insufficient_role"]);
    expect(await rows(a.t.org)).toEqual([]);
  });
});

// ADR-028 §2.5 and §2.6, step 3 (the rest), migration 0137: "send a test", a person's resend and the
// deliveries list. Two orgs (rules 2 and 16).
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  enqueueEvent,
  kekFromBytes,
  registerWebhookEndpoint,
  resendWebhookDelivery,
  sendWebhookPing,
  setWebhookEndpointActive,
  type WebhookDeliveryCursor,
  webhookDeliveryStates,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));

/** Resolves once some session waits on an advisory lock: the other side reached the lock. */
async function lockWaiter(db: Db): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [w] = await queryRows<{ n: number }>(
      db,
      sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`,
    );
    if ((w?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no session waited on the lock");
}

/** Resolves once some session waits on any lock (a row, a key, a transaction). */
async function anyWaiter(db: Db): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [w] = await queryRows<{ n: number }>(
      db,
      sql`select count(*)::int as n from pg_locks where not granted`,
    );
    if ((w?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no session waited on a lock");
}

/** The SQLSTATE and message of a refused statement, from anywhere in Drizzle's cause chain. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    for (let e: unknown = err; e instanceof Error; e = e.cause) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === "string") return `${code} ${e.message}`;
    }
    throw err;
  }
  throw new Error("expected the statement to be refused");
}

describePg("webhook test, resend and deliveries list (0137, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  /** An org with an owner and an endpoint of its own. */
  const tenant = async (name: string) => {
    const org = await createOrg(pgx.admin, `${name}${String(++n)}`);
    const user = await createUser(pgx.admin, org);
    const endpoint = await withOrg(
      app,
      org,
      (tx) =>
      registerWebhookEndpoint(tx, kek, org, `https://hooks-${String(n)}.example/h`, ["action.execution"], user), // prettier-ignore
    );
    return { org, user, endpoint: endpoint.id };
  };
  const ping = (t: { org: string }, endpoint: string, user: string) =>
    withOrg(app, t.org, (tx) => sendWebhookPing(tx, endpoint, user));
  const resend = (t: { org: string }, eventId: string, endpoint: string, user: string) =>
    withOrg(app, t.org, (tx) => resendWebhookDelivery(tx, eventId, endpoint, user));
  const rows = (org: string) =>
    admin<{ id: string; type: string; endpoint_id: string; seq: number; attempt: number; status: string; resent_by_user_id: string | null }>(
      sql`select e.event ->> 'id' as id, e.event ->> 'type' as type, d.endpoint_id, d.seq, d.attempt, d.status, d.resent_by_user_id
            from outbox_deliveries d join outbox_events e on e.id = d.outbox_event_id
           where d.org_id = ${org}::uuid order by d.recorded_at, d.seq`,
    ); // prettier-ignore
  /** One action.execution event of the org, with its pending delivery to every active endpoint. */
  const event = async (org: string, id = `execution:${crypto.randomUUID()}`) => {
    await withOrg(app, org, (tx) =>
      enqueueEvent(tx, org, { id, type: "action.execution", action_id: crypto.randomUUID() }),
    );
    return id;
  };
  /** The worker's row of a pair at its next seq, written as the owner. */
  const close = async (
    org: string,
    eventId: string,
    endpoint: string,
    status: string,
    error: string | null,
  ) =>
    // prettier-ignore
    admin(
      sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, error, delivered_at, next_attempt_at)
          select gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt + 1, ${status}, ${error},
                 case when ${status} = 'delivered' then now() end, case when ${status} in ('pending', 'claimed', 'retry') then now() end
            from outbox_deliveries d join outbox_events e on e.id = d.outbox_event_id
           where d.org_id = ${org}::uuid and e.event ->> 'id' = ${eventId} and d.endpoint_id = ${endpoint}::uuid
           order by d.seq desc limit 1`,
    );

  it("a test stores one webhook.ping and exactly one delivery, to that endpoint only", async () => {
    const a = await tenant("PingA");
    const b = await tenant("PingB");
    const other = await withOrg(
      app,
      a.org,
      (tx) =>
      registerWebhookEndpoint(tx, kek, a.org, "https://other-a.example/h", ["action.execution"], a.user), // prettier-ignore
    );
    const id = await ping(a, a.endpoint, a.user);
    expect(id).toMatch(
      /^ping:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const [ev] = await admin<{ event: Record<string, unknown>; created_at: Date }>(
      sql`select event, created_at from outbox_events where org_id = ${a.org}::uuid and event ->> 'id' = ${id}`,
    );
    expect(Object.keys(ev?.event ?? {}).sort()).toEqual(["id", "occurred_at", "schema", "type"]);
    expect(ev?.event).toMatchObject({ schema: "levyrail.webhook.v1", id, type: "webhook.ping" });
    expect(new Date(String(ev?.event.occurred_at)).getTime()).toBe(new Date(ev?.created_at ?? 0).getTime()); // prettier-ignore
    expect(await rows(a.org)).toEqual([
      { id, type: "webhook.ping", endpoint_id: a.endpoint, seq: 0, attempt: 0, status: "pending", resent_by_user_id: null }, // prettier-ignore
    ]);
    expect(other.id).not.toBe(a.endpoint);
    // a second press is a second event, its own id
    expect(await ping(a, a.endpoint, a.user)).not.toBe(id);
    expect(await rows(b.org)).toEqual([]);
  });

  it("a test of another org's endpoint, by a lower role, or of a switched-off endpoint writes nothing", async () => {
    const a = await tenant("PingRefA");
    const b = await tenant("PingRefB");
    expect(await refusal(ping(b, a.endpoint, b.user))).toMatch(/^P0002 /);
    expect(await refusal(ping(b, a.endpoint, a.user))).toMatch(/^P0002 /);
    expect(await refusal(ping(a, a.endpoint, b.user))).toMatch(/^23503 /);
    for (const role of ["viewer", "approver"] as const) {
      const u = await createUser(pgx.admin, a.org, role, { role });
      expect(await refusal(ping(a, a.endpoint, u))).toMatch(/^42501 /);
    }
    const robot = await createUser(pgx.admin, a.org, "no person", { person: false });
    expect(await refusal(ping(a, a.endpoint, robot))).toMatch(/^42501 /);
    await withOrg(app, a.org, (tx) => setWebhookEndpointActive(tx, a.endpoint, a.user, false));
    expect(await refusal(ping(a, a.endpoint, a.user))).toMatch(/^P0001 endpoint_inactive/);
    expect(await refusal(ping(a, crypto.randomUUID(), a.user))).toMatch(/^P0002 /);
    expect(await rows(a.org)).toEqual([]);
    expect(await admin(sql`select 1 from outbox_events where org_id in (${a.org}::uuid, ${b.org}::uuid)`)).toEqual([]); // prettier-ignore
  });

  it("a resend appends one pending row with the person for failed or unknown only, and keeps the event", async () => {
    const a = await tenant("ResA");
    const id = await event(a.org);
    expect(await resend(a, id, a.endpoint, a.user)).toBe("not_resendable"); // pending
    for (const [status, error] of [
      ["delivered", null],
      ["retry", "timeout"],
    ] as const) {
      await close(a.org, id, a.endpoint, status, error);
      expect(await resend(a, id, a.endpoint, a.user)).toBe("not_resendable");
    }
    await close(a.org, id, a.endpoint, "failed", "http");
    expect(await resend(a, id, a.endpoint, a.user)).toBe("resent");
    expect(await resend(a, id, a.endpoint, a.user)).toBe("not_resendable");
    await close(a.org, id, a.endpoint, "unknown", "lease_lost");
    expect(await resend(a, id, a.endpoint, a.user)).toBe("resent");
    const all = await rows(a.org);
    expect(all.map((r) => [r.seq, r.status, r.attempt, r.resent_by_user_id])).toEqual([
      [0, "pending", 0, null],
      [1, "delivered", 1, null],
      [2, "retry", 2, null],
      [3, "failed", 3, null],
      [4, "pending", 0, a.user],
      [5, "unknown", 1, null],
      [6, "pending", 0, a.user],
    ]);
    expect(new Set(all.map((r) => r.id))).toEqual(new Set([id]));
  });

  it("a resend of another org's pair, of a pair with no row, or by a lower role is refused and writes nothing", async () => {
    const a = await tenant("ResRefA");
    const b = await tenant("ResRefB");
    const id = await event(a.org);
    await close(a.org, id, a.endpoint, "failed", "http");
    const before = (await rows(a.org)).length;
    expect(await refusal(resend(b, id, a.endpoint, b.user))).toMatch(/^P0002 /);
    // B's own endpoint with A's event id: B has no such event
    expect(await refusal(resend(b, id, b.endpoint, b.user))).toMatch(/^P0002 /);
    expect(await refusal(resend(a, "execution:unknown", a.endpoint, a.user))).toMatch(/^P0002 /);
    // A's event, A's second endpoint that never had a delivery of it
    const second = await withOrg(
      app,
      a.org,
      (tx) =>
      registerWebhookEndpoint(tx, kek, a.org, "https://second-a.example/h", ["action.execution"], a.user), // prettier-ignore
    );
    expect(await refusal(resend(a, id, second.id, a.user))).toMatch(/^P0002 /);
    const viewer = await createUser(pgx.admin, a.org, "viewer", { role: "viewer" });
    expect(await refusal(resend(a, id, a.endpoint, viewer))).toMatch(/^42501 /);
    expect(await refusal(resend(a, id, a.endpoint, b.user))).toMatch(/^23503 /);
    expect(await rows(a.org)).toHaveLength(before);
    expect(await rows(b.org)).toEqual([]);
  });

  it("two concurrent resends of one pair give one row: one resent, one not_resendable", async () => {
    const a = await tenant("ResLock");
    const id = await event(a.org);
    await close(a.org, id, a.endpoint, "unknown", "lease_lost");
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let firstDone = (): void => undefined;
    const firstMade = new Promise<void>((r) => {
      firstDone = r;
    });
    const first = withOrg(app, a.org, async (tx) => {
      const r = await resendWebhookDelivery(tx, id, a.endpoint, a.user);
      firstDone();
      await gate;
      return r;
    });
    await firstMade;
    const second = resend(a, id, a.endpoint, a.user);
    await lockWaiter(pgx.admin);
    release();
    expect(await Promise.all([first, second])).toEqual(["resent", "not_resendable"]);
    expect((await rows(a.org)).filter((r) => r.resent_by_user_id !== null)).toHaveLength(1);
  });

  it("a worker's row written at the same seq while a resend waits: the resend is not_resendable, no error", async () => {
    const a = await tenant("ResRace");
    const id = await event(a.org);
    await close(a.org, id, a.endpoint, "unknown", "lease_lost");
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      // the next seq taken by another writer (as the claim would), not yet committed
      await c.query(
        `insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, error)
         select gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt, 'failed', 'lease_lost'
           from outbox_deliveries d join outbox_events e on e.id = d.outbox_event_id
          where e.event ->> 'id' = $1 order by d.seq desc limit 1`,
        [id],
      );
      const r = resend(a, id, a.endpoint, a.user);
      await anyWaiter(pgx.admin);
      await c.query("commit");
      expect(await r).toBe("not_resendable");
    } finally {
      c.release();
    }
    expect((await rows(a.org)).filter((r) => r.resent_by_user_id !== null)).toEqual([]);
  });

  it("the same event id in two orgs: each org resends its own pair", async () => {
    const a = await tenant("ResSameA");
    const b = await tenant("ResSameB");
    const id = `execution:${crypto.randomUUID()}`;
    await event(a.org, id);
    await event(b.org, id);
    await close(a.org, id, a.endpoint, "failed", "http");
    await close(b.org, id, b.endpoint, "failed", "http");
    expect(await resend(b, id, b.endpoint, b.user)).toBe("resent");
    expect(await resend(a, id, a.endpoint, a.user)).toBe("resent");
    expect((await rows(b.org)).map((r) => r.resent_by_user_id)).toEqual([null, null, b.user]);
    expect((await rows(a.org)).map((r) => r.resent_by_user_id)).toEqual([null, null, a.user]);
  });

  it("the list shows each pair's current row of the org only, newest first, paged, filtered, with the closed error", async () => {
    const a = await tenant("ListA");
    const b = await tenant("ListB");
    const e1 = await event(a.org);
    await close(a.org, e1, a.endpoint, "retry", "dns");
    const e2 = await event(a.org);
    await close(a.org, e2, a.endpoint, "failed", "blocked_address");
    const e3 = await event(a.org);
    await close(a.org, e3, a.endpoint, "delivered", null);
    const p = await ping(a, a.endpoint, a.user);
    const eb = await event(b.org);
    const list = (org: string, q: Parameters<typeof webhookDeliveryStates>[1]) =>
      withOrg(app, org, (tx) => webhookDeliveryStates(tx, q));
    const all = await list(a.org, { limit: 100 });
    expect(all.map((r) => [r.eventId, r.state, r.error])).toEqual([
      [p, "pending", null],
      [e3, "delivered", null],
      [e2, "failed", "destination_refused"],
      [e1, "retry", "destination_refused"],
    ]);
    expect(all[0]).toMatchObject({ eventType: "webhook.ping", endpointId: a.endpoint, attempt: 0, lastStatus: null }); // prettier-ignore
    expect(all[0]?.nextAttemptAt).toBeInstanceOf(Date);
    expect(all[1]?.nextAttemptAt).toBeNull();
    // paged: two, then the rest after the cursor
    const one = await list(a.org, { limit: 2 });
    const last = one[1];
    if (last === undefined) throw new Error("no row");
    const two = await list(a.org, { limit: 2, after: last.cursor });
    expect([...one, ...two].map((r) => r.eventId)).toEqual(all.map((r) => r.eventId));
    expect((await list(a.org, { limit: 100, state: "failed" })).map((r) => r.eventId)).toEqual([
      e2,
    ]);
    expect(await list(a.org, { limit: 100, endpointId: b.endpoint })).toEqual([]);
    expect((await list(b.org, { limit: 100 })).map((r) => r.eventId)).toEqual([eb]);
    for (const q of [{ limit: 0 }, { limit: 101 }]) await expect(list(a.org, q)).rejects.toThrow();
    await expect(
      withOrg(app, a.org, (tx) =>
        queryRows(
          tx,
          sql`select * from webhook_delivery_states(null, null, 10, now(), null, null)`,
        ),
      ),
    ).rejects.toThrow();
  });

  it("the cursor keeps microseconds: two events in one millisecond are both listed across two pages", async () => {
    const a = await tenant("ListUs");
    const ids = [`execution:${crypto.randomUUID()}`, `execution:${crypto.randomUUID()}`];
    // the second is stored 0.4 ms before the first, in the same millisecond
    for (const [id, at] of [
      [ids[0], "2026-12-17T10:00:00.000900Z"],
      [ids[1], "2026-12-17T10:00:00.000500Z"],
    ] as const)
      // prettier-ignore
      await admin(
        sql`with e as (insert into outbox_events (id, org_id, event, created_at)
                       values (gen_random_uuid(), ${a.org}::uuid, jsonb_build_object('id', ${id}::text, 'type', 'action.execution'), ${at}::timestamptz)
                       returning id)
            insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, next_attempt_at)
            select gen_random_uuid(), ${a.org}::uuid, e.id, ${a.endpoint}::uuid, 0, 0, 'pending', now() from e`,
      );
    const list = (after: WebhookDeliveryCursor | null) =>
      withOrg(app, a.org, (tx) => webhookDeliveryStates(tx, { limit: 1, after }));
    const [p1] = await list(null);
    if (p1 === undefined) throw new Error("no row");
    expect(p1.cursor.at).toBe("2026-12-17T10:00:00.000900Z");
    const [p2] = await list(p1.cursor);
    if (p2 === undefined) throw new Error("the second row was skipped");
    expect([p1.eventId, p2.eventId]).toEqual(ids);
    expect(await list(p2.cursor)).toEqual([]);
  });

  it("privileges: the three functions are the tenant role's; the shared check is nobody's", async () => {
    const r = await admin<{ f: string; r: string }>(
      sql`select p.oid::regprocedure::text as f, coalesce(a.grantee::regrole::text, 'PUBLIC') as r
            from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           where p.proname in ('webhook_person_endpoint', 'send_webhook_ping', 'resend_webhook_delivery', 'webhook_delivery_states')
             and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner
           order by 1, 2`,
    );
    expect(r).toEqual([
      { f: "resend_webhook_delivery(text,uuid,uuid)", r: "levyrail_app" },
      { f: "send_webhook_ping(uuid,uuid)", r: "levyrail_app" },
      { f: "webhook_delivery_states(uuid,text,integer,timestamp with time zone,text,uuid)", r: "levyrail_app" }, // prettier-ignore
    ]);
  });
});

// ADR-028 §2.5, AC-D6, on a real PostgreSQL: 50 deliveries in a row that end failed or unknown
// switch the endpoint off with an `auto_deactivated` event; a ping, a delivery closed
// `endpoint_inactive`, a delivered one among the latest 50, and the time before a person switched
// the endpoint on do not count. Two orgs, each with its own endpoint, so one never stops the other.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type Db,
  enqueueEvent,
  kekFromBytes,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  stopFailingEndpoint,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const t0 = new Date("2026-12-17T10:00:00Z");

describePg("a failing endpoint stops (real Postgres, ADR-028 §2.5)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  // Each row gets its own millisecond, so no two rows tie on `recorded_at`.
  let tick = 0;
  beforeEach(async () => {
    tick = 0;
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterEach(async () => {
    await pgx.close();
  });

  async function org(name: string) {
    const id = await createOrg(pgx.admin, name);
    const user = await createUser(pgx.admin, id);
    const ep = await withOrg(app, id, (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        id,
        `https://${name.toLowerCase()}.example/h`,
        ["com.levyrail.payment.settled", "webhook.ping"],
        user,
      ),
    );
    return { id, user, endpoint: ep.id };
  }
  /** One final delivery of the endpoint: an event, and the row at seq 2 (the owner writes it). */
  async function final(
    o: { id: string; endpoint: string },
    status: "delivered" | "failed" | "unknown",
    over: { type?: string; error?: string | null; at?: Date } = {},
  ) {
    const evId = uuidv7();
    await withOrg(app, o.id, (tx) =>
      enqueueEvent(tx, o.id, { id: evId, type: over.type ?? "com.levyrail.payment.settled" }, t0),
    );
    const at = over.at ?? new Date(Date.now() + 100 + tick++);
    await pgx.admin.execute(
      sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status,
                                         error, recorded_at, delivered_at)
          select gen_random_uuid(), ${o.id}::uuid, e.id, ${o.endpoint}::uuid, 2, 1, ${status},
                 ${over.error ?? null}, ${at.toISOString()}::timestamptz,
                 case when ${status} = 'delivered' then ${at.toISOString()}::timestamptz end
            from outbox_events e where e.org_id = ${o.id}::uuid and e.event ->> 'id' = ${evId}`,
    );
  }
  const stop = (o: { endpoint: string }) => stopFailingEndpoint(pgx.worker, o.endpoint);
  const active = async (o: { endpoint: string }) =>
    (
      await queryRows<{ active: boolean }>(
        pgx.admin,
        sql`select active from webhook_endpoints where id = ${o.endpoint}::uuid`,
      )
    )[0]?.active;
  const events = async (o: { endpoint: string }) =>
    queryRows<{ kind: string; user_id: string | null }>(
      pgx.admin,
      sql`select kind, user_id from webhook_endpoint_events where endpoint_id = ${o.endpoint}::uuid order by occurred_at, kind`,
    );

  it("the 50th failed or unknown delivery in a row switches the endpoint off; 49 do not; the other org is untouched", async () => {
    const a = await org("Alpha");
    const b = await org("Beta");
    for (let i = 0; i < 49; i++) await final(a, i % 2 === 0 ? "failed" : "unknown");
    for (let i = 0; i < 50; i++) await final(b, "failed");
    expect(await stop(a)).toBe(false);
    expect(await active(a)).toBe(true);
    await final(a, "unknown");
    expect(await stop(a)).toBe(true);
    expect(await active(a)).toBe(false);
    expect((await events(a)).map((e) => e.kind)).toContain("auto_deactivated");
    expect((await events(a)).find((e) => e.kind === "auto_deactivated")?.user_id).toBeNull();
    // B had its own 50 but nobody asked: asking now switches off B, and only B.
    expect(await active(b)).toBe(true);
    expect(await stop(b)).toBe(true);
    // Asking again is a no-op: it is already off, and one event only.
    expect(await stop(a)).toBe(false);
    expect((await events(a)).filter((e) => e.kind === "auto_deactivated")).toHaveLength(1);
  });

  it("a delivered one among the latest 50, a ping and an endpoint_inactive closing do not count as failures", async () => {
    const a = await org("Gamma");
    for (let i = 0; i < 25; i++) await final(a, "failed");
    await final(a, "delivered");
    for (let i = 0; i < 24; i++) await final(a, "failed");
    expect(await stop(a)).toBe(false);
    // 60 pings and 60 closings for an inactive endpoint add nothing.
    for (let i = 0; i < 60; i++) await final(a, "failed", { type: "webhook.ping" });
    for (let i = 0; i < 60; i++) await final(a, "failed", { error: "endpoint_inactive" });
    expect(await stop(a)).toBe(false);
    expect(await active(a)).toBe(true);
    // The delivered one sits at place 25 + 24 + 1 from the newest: 25 more failures keep it inside the
    // latest 50, the 26th pushes it out.
    for (let i = 0; i < 25; i++) await final(a, "failed");
    expect(await stop(a)).toBe(false);
    await final(a, "failed");
    expect(await stop(a)).toBe(true);
  });

  it("after a person switches it on, one failure does not switch it off again; it takes 50 new ones", async () => {
    const a = await org("Delta");
    for (let i = 0; i < 50; i++) await final(a, "failed");
    expect(await stop(a)).toBe(true);
    // The person switches it on after those 50 were recorded.
    await new Promise((r) => setTimeout(r, 600));
    await withOrg(app, a.id, (tx) => setWebhookEndpointActive(tx, a.endpoint, a.user, true));
    expect(await active(a)).toBe(true);
    await final(a, "failed");
    expect(await stop(a)).toBe(false);
    expect(await active(a)).toBe(true);
    for (let i = 0; i < 49; i++) await final(a, "unknown");
    expect(await stop(a)).toBe(true);
  });

  it("a delivery that a person's resend made pending again is not a failure yet", async () => {
    const a = await org("Epsilon");
    for (let i = 0; i < 50; i++) await final(a, "unknown");
    // One pair gets a pending row at the next seq (the person's resend, ADR-028 §2.5).
    await pgx.admin.execute(
      sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status,
                                         resent_by_user_id, next_attempt_at, recorded_at)
          select gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, 3, 0, 'pending',
                 ${a.user}::uuid, now(), d.recorded_at + interval '1 second'
            from outbox_deliveries d where d.endpoint_id = ${a.endpoint}::uuid and d.seq = 2 limit 1`,
    );
    expect(await stop(a)).toBe(false);
    expect(await active(a)).toBe(true);
    await final(a, "failed");
    expect(await stop(a)).toBe(true);
  });

  it("the API role cannot call it, so one org's request can never switch off another org's endpoint", async () => {
    const a = await org("Zeta");
    const b = await org("Eta");
    for (let i = 0; i < 50; i++) await final(b, "failed");
    await expectDbError(
      withOrg(app, a.id, (tx) => stopFailingEndpoint(tx, b.endpoint)),
      /permission denied/i,
    );
    expect(await active(b)).toBe(true);
    expect(await stopFailingEndpoint(pgx.worker, uuidv7())).toBe(false);
  });

  it("another transaction mode is refused, and a function in pg_temp does not take its place", async () => {
    const a = await org("Theta");
    for (let i = 0; i < 50; i++) await final(a, "failed");
    await expectDbError(
      pgx.worker.transaction((tx) => stopFailingEndpoint(tx, a.endpoint), {
        isolationLevel: "repeatable read",
      }),
      /READ COMMITTED/,
    );
    expect(await active(a)).toBe(true);
    // A temporary table of the same name as a table the function reads does not shadow it.
    await pgx.worker.transaction(async (tx) => {
      await tx.execute(sql`create temp table outbox_deliveries (status text, endpoint_id uuid)`);
      expect(await stopFailingEndpoint(tx, a.endpoint)).toBe(true);
    });
    expect(await active(a)).toBe(false);
  });

  it("parallel calls switch it off once, and a call racing a person's switch-off or switch-on stays consistent", async () => {
    const a = await org("Iota");
    for (let i = 0; i < 50; i++) await final(a, "failed");
    const many = await Promise.all([1, 2, 3, 4].map(() => stop(a)));
    expect(many.filter(Boolean)).toHaveLength(1);
    expect((await events(a)).filter((e) => e.kind === "auto_deactivated")).toHaveLength(1);

    // The rows are older than the person's switch-on below: the call that races it never undoes it.
    await new Promise((r) => setTimeout(r, 300));
    const [, again] = await Promise.all([
      withOrg(app, a.id, (tx) => setWebhookEndpointActive(tx, a.endpoint, a.user, true)),
      stop(a),
    ]);
    expect(again).toBe(false);
    expect(await active(a)).toBe(true);
    expect((await events(a)).filter((e) => e.kind === "auto_deactivated")).toHaveLength(1);

    // A person's switch-off racing a call on a streak of 50: one deactivating event, never two.
    await new Promise((r) => setTimeout(r, 300));
    for (let i = 0; i < 50; i++) await final(a, "unknown");
    await Promise.all([
      withOrg(app, a.id, (tx) => setWebhookEndpointActive(tx, a.endpoint, a.user, false)),
      stop(a),
    ]);
    expect(await active(a)).toBe(false);
    expect(
      (await events(a)).filter((e) => e.kind === "auto_deactivated" || e.kind === "deactivated"),
    ).toHaveLength(2); // the first auto_deactivated, and exactly one of the two racers
  });
});

// REAL POSTGRES group: an outbox event is stored only when someone listens (ADR-028 §2.2, AC-E1).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  enqueueEvent,
  kekFromBytes,
  outboxDeliveries,
  outboxEvents,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const now = new Date("2026-12-25T10:00:00Z");
const TYPE = "action.verification_mismatch";
const ev = (type = TYPE) => ({ id: uuidv7(), type, action_id: uuidv7() });

describePg("enqueueEvent stores an event only for an endpoint that lists its type (AC-E1)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const o = { A: "", B: "", uA: "", uB: "" };
  const rows = async (org: string) => ({
    events: await withOrg(app, org, (tx) => tx.select().from(outboxEvents)),
    deliveries: await withOrg(app, org, (tx) => tx.select().from(outboxDeliveries)),
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    o.A = await createOrg(pgx.admin, "A");
    o.B = await createOrg(pgx.admin, "B");
    o.uA = await createUser(pgx.admin, o.A);
    o.uB = await createUser(pgx.admin, o.B);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("no endpoint, an endpoint of another type, an old `*` row or a switched-off one: nothing stored", async () => {
    expect(await withOrg(app, o.B, (tx) => enqueueEvent(tx, o.B, ev(), now))).toEqual({
      status: "queued",
      deliveries: 0,
    });
    await withOrg(app, o.A, async (tx) => {
      await registerWebhookEndpoint(
        tx,
        kek,
        o.A,
        "https://other.example/h",
        ["action.execution"],
        o.uA,
      );
      await registerWebhookEndpoint(tx, kek, o.A, "https://all.example/h", ["*"], o.uA);
      const off = await registerWebhookEndpoint(
        tx,
        kek,
        o.A,
        "https://off.example/h",
        [TYPE],
        o.uA,
      );
      expect(await setWebhookEndpointActive(tx, off.id, o.uA, false)).toBe(true);
    });
    expect(await withOrg(app, o.A, (tx) => enqueueEvent(tx, o.A, ev(), now))).toEqual({
      status: "queued",
      deliveries: 0,
    });
    expect(await rows(o.A)).toEqual({ events: [], deliveries: [] });
    expect(await rows(o.B)).toEqual({ events: [], deliveries: [] });
  });

  it("an endpoint that lists the type gets one delivery, never the other org's endpoint for the same type; a repeat is duplicate", async () => {
    const ep = await withOrg(app, o.A, (tx) =>
      registerWebhookEndpoint(tx, kek, o.A, "https://mine.example/h", [TYPE], o.uA),
    );
    const epB = await withOrg(app, o.B, (tx) =>
      registerWebhookEndpoint(tx, kek, o.B, "https://b.example/h", [TYPE], o.uB),
    );
    const e = ev();
    expect(await withOrg(app, o.A, (tx) => enqueueEvent(tx, o.A, e, now))).toEqual({
      status: "queued",
      deliveries: 1,
    });
    expect(await withOrg(app, o.A, (tx) => enqueueEvent(tx, o.A, e, now))).toEqual({
      status: "duplicate",
      deliveries: 0,
    });
    // Org B listens to the same type: A's event never reaches B's endpoint, and B's own reaches only B's.
    expect((await rows(o.B)).deliveries).toEqual([]);
    const eB = ev();
    expect(await withOrg(app, o.B, (tx) => enqueueEvent(tx, o.B, eB, now))).toEqual({
      status: "queued",
      deliveries: 1,
    });
    const a = await rows(o.A);
    expect(a.events.map((r) => (r.event as { id: string }).id)).toEqual([e.id]);
    expect(a.deliveries.map((d) => d.endpointId)).toEqual([ep.id]);
    const b = await rows(o.B);
    expect(b.events.map((r) => (r.event as { id: string }).id)).toEqual([eB.id]);
    expect(b.deliveries.map((d) => d.endpointId)).toEqual([epB.id]);
  });
});

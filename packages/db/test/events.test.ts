import { verifyWebhook } from "@levyrail/contracts";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type Db,
  type OutboxEvent,
  type SendWebhook,
  type WebhookRequest,
  claimDueDeliveriesAt,
  deliver,
  enqueueEvent,
  inboxProcessed,
  kekFromBytes,
  outboxDeliveries,
  outboxEvents,
  recordInbox,
  recordInboxProcessing,
  registerWebhookEndpoint as registerInOrg,
  retryDelaySeconds,
  setWebhookEndpointActive,
  withOrg,
  uuidv7,
  webhookEndpointEvents,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { freshPglite, sha } from "./pglite.js";

const kek = kekFromBytes(randomBytes(32));
/** Set-up: an endpoint is registered in its own org's session, as the API does (0155). */
const registerWebhookEndpoint = (
  d: Db,
  ...a: Parameters<typeof registerInOrg> extends [Db, ...infer R] ? R : never
) => withOrg(d, a[1], (tx) => registerInOrg(tx, ...a));
const t0 = new Date("2026-11-19T10:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);
let db: Db;
let A = "";
let U = "";

beforeEach(async () => {
  ({ db } = await freshPglite());
  A = await createOrg(db, "A");
  U = await createUser(db, A);
});

const event = (type = "com.levyrail.payment.settled"): OutboxEvent => ({
  specversion: "1.0",
  id: uuidv7(),
  type,
  source: "levyrail",
  data: { transaction_id: uuidv7() },
});

describe("inbox", () => {
  it("a repeated event is a duplicate; processing attempts are logged", async () => {
    const e = { source: "x402", eventId: "evt-1", type: "payment", payloadHash: sha("a") };
    const first = await recordInbox(db, A, e);
    expect(first.status).toBe("new");
    expect(await recordInbox(db, A, e)).toEqual({ status: "duplicate", id: first.id });
    expect(await inboxProcessed(db, A, first.id)).toBe(false);
    expect(await recordInboxProcessing(db, A, first.id, "invalid", "refund_of: no sale")).toBe(1);
    expect(await inboxProcessed(db, A, first.id)).toBe(false);
    expect(await recordInboxProcessing(db, A, first.id, "created")).toBe(2);
    expect(await inboxProcessed(db, A, first.id)).toBe(true);
  });
});

describe("outbox and webhook delivery", () => {
  it("enqueues once per event id, only for matching active endpoints", async () => {
    const all = await registerWebhookEndpoint(
      db,
      kek,
      A,
      "https://a.example/hook",
      ["com.levyrail.payment.settled"],
      U,
    );
    await registerWebhookEndpoint(
      db,
      kek,
      A,
      "https://b.example/hook",
      ["com.levyrail.quote.issued"],
      U,
    );
    const off = await registerWebhookEndpoint(
      db,
      kek,
      A,
      "https://c.example/hook",
      ["com.levyrail.payment.settled"],
      U,
    );
    expect(await withOrg(db, A, (tx) => setWebhookEndpointActive(tx, off.id, U, false))).toBe(true);
    expect(await withOrg(db, A, (tx) => setWebhookEndpointActive(tx, off.id, U, false))).toBe(
      false,
    );
    expect((await db.select().from(webhookEndpointEvents)).map((r) => r.kind)).toEqual([
      "created",
      "created",
      "created",
      "deactivated",
    ]);
    const ev = event();
    expect(await enqueueEvent(db, A, ev, t0)).toEqual({ status: "queued", deliveries: 1 });
    expect(await enqueueEvent(db, A, ev, t0)).toEqual({ status: "duplicate", deliveries: 0 });
    expect(all.secret).toMatch(/^whsec_/);
  });

  it("rejects personal data and non-https urls", async () => {
    const bad = { ...event(), data: { buyer: { display_name: "Fictional Person" } } };
    await expect(enqueueEvent(db, A, bad, t0)).rejects.toThrow(/personal data/);
    await expect(registerWebhookEndpoint(db, kek, A, "http://x.example", ["*"], U)).rejects.toThrow(
      /https/,
    );
  });

  it("signs so verifyWebhook accepts it, with the same webhook-id on every try", async () => {
    const o = await createOrg(db, "Signed");
    const ep = await registerWebhookEndpoint(
      db,
      kek,
      o,
      "https://s.example/hook",
      ["com.levyrail.payment.settled"],
      await createUser(db, o),
    );
    const ev = event();
    await enqueueEvent(db, o, ev, t0);
    const seen: WebhookRequest[] = [];
    let n = 0;
    const flaky: SendWebhook = (r) => {
      seen.push(r);
      return Promise.resolve(
        ++n === 1
          ? { kind: "response", status: 503, retryAfter: "120" }
          : { kind: "response", status: 204, retryAfter: null },
      );
    };
    let now = t0;
    for (const expected of ["retry", "delivered"]) {
      const [c] = await claimDueDeliveriesAt(db, 10, now);
      if (c === undefined) throw new Error("nothing due");
      expect(await deliver(db, kek, c, flaky, now)).toBe(expected);
      now = at(retryDelaySeconds(1) * 1000);
    }
    expect(seen).toHaveLength(2);
    for (const r of seen) {
      expect(
        verifyWebhook(
          r.headers,
          r.body,
          [ep.secret],
          new Date(Number(r.headers["webhook-timestamp"]) * 1000),
        ).ok,
      ).toBe(true);
      expect(r.headers["webhook-id"]).toBe(ev.id);
    }
    expect(JSON.parse(seen[0]?.body ?? "{}")).toMatchObject({ id: ev.id });
    expect(await claimDueDeliveriesAt(db, 10, at(48 * 3_600_000))).toEqual([]);
  });

  it("a connect failure is retried on the exponential schedule, then marked failed", async () => {
    const o = await createOrg(db, "Down");
    await registerWebhookEndpoint(
      db,
      kek,
      o,
      "https://down.example/hook",
      ["com.levyrail.payment.settled"],
      await createUser(db, o),
    );
    await enqueueEvent(db, o, event(), t0);
    const fails: SendWebhook = () =>
      Promise.resolve({ kind: "error", error: "connect", requestSent: false });
    let now = t0;
    const waits: number[] = [];
    let last = "";
    for (let i = 0; i < 40; i++) {
      const claims = await claimDueDeliveriesAt(db, 10, now);
      if (claims.length === 0) {
        const rows = await db.select().from(outboxDeliveries);
        const next = rows
          .filter((r) => r.orgId === o && r.status === "retry")
          .map((r) => r.nextAttemptAt)
          .filter((d): d is Date => d !== null)
          .sort((a, b) => b.getTime() - a.getTime())[0];
        if (next === undefined || next <= now) break;
        waits.push((next.getTime() - now.getTime()) / 1000);
        now = next;
        continue;
      }
      for (const c of claims) last = await deliver(db, kek, c, fails, now);
    }
    expect(last).toBe("failed");
    expect(waits.slice(0, 5)).toEqual([30, 60, 120, 240, 480]);
    expect(waits.length).toBe(11);
    expect(now.getTime() - t0.getTime()).toBeLessThanOrEqual(24 * 3_600_000);
    expect(await claimDueDeliveriesAt(db, 10, at(72 * 3_600_000))).toEqual([]);
    const rows = (await db.select().from(outboxDeliveries)).filter((r) => r.orgId === o);
    expect(rows.at(-1)?.status).not.toBe("pending");
    expect(
      rows.some((r) => r.status === "failed" && r.error === "connect" && r.statusCode === null),
    ).toBe(true);
  });

  it("an abandoned claim is closed unknown, lease_lost, and never claimed again (ADR-028 §2.5)", async () => {
    const o = await createOrg(db, "Lease");
    await registerWebhookEndpoint(
      db,
      kek,
      o,
      "https://l.example/hook",
      ["com.levyrail.payment.settled"],
      await createUser(db, o),
    );
    await enqueueEvent(db, o, event(), t0);
    const [c1] = await claimDueDeliveriesAt(db, 10, t0);
    expect(c1?.attempt).toBe(1);
    expect(await claimDueDeliveriesAt(db, 10, at(60_000))).toEqual([]);
    expect(await claimDueDeliveriesAt(db, 10, at(121_000))).toEqual([]);
    expect(await claimDueDeliveriesAt(db, 10, at(3_600_000))).toEqual([]);
    const rows = (await db.select().from(outboxDeliveries)).filter((r) => r.orgId === o);
    expect(rows.map((r) => [r.seq, r.status, r.error])).toEqual(
      expect.arrayContaining([[2, "unknown", "lease_lost"]]),
    );
  });

  it("no personal data in outbox_events (scan)", async () => {
    await registerWebhookEndpoint(
      db,
      kek,
      A,
      "https://p.example/hook",
      ["com.levyrail.payment.settled", "com.levyrail.quote.issued"],
      U,
    );
    await enqueueEvent(db, A, event(), t0);
    await enqueueEvent(db, A, event("com.levyrail.quote.issued"), t0);
    const rows = await db.select().from(outboxEvents);
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toMatch(
      /display_name|trader_name|trader_address|Fictional Person/,
    );
  });
});

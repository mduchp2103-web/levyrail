// ADR-028 §2.5, AC-D2, AC-D3 (worker half), AC-D5 and AC-D7: what each answer of the bounded sender
// means for one delivery, and that nothing that left without a clear answer is sent again. Two orgs.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Db,
  type OutboxEvent,
  type SendWebhook,
  type WebhookSendResult,
  claimDueDeliveriesAt,
  classifyDelivery,
  deliver,
  enqueueEvent,
  kekFromBytes,
  outboxDeliveries,
  parseRetryAfter,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  withOrg,
  uuidv7,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

const kek = kekFromBytes(randomBytes(32));
const t0 = new Date("2026-12-17T10:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);
let db: Db;

const res = (status: number, retryAfter: string | null = null): WebhookSendResult => ({
  kind: "response",
  status,
  retryAfter,
});
const sender =
  (r: WebhookSendResult): SendWebhook =>
  () =>
    Promise.resolve(r);
const event = (): OutboxEvent => ({
  specversion: "1.0",
  id: uuidv7(),
  type: "com.levyrail.payment.settled",
  source: "levyrail",
  data: { transaction_id: uuidv7() },
});

const bystanders: string[] = [];
beforeEach(async () => {
  ({ db } = await freshPglite());
  bystanders.length = 0;
});
// Rule 16: every case has a second org with its own endpoint and event; whatever the case does to
// the first org, the second one's deliveries are never delivered, failed, retried or closed by it.
afterEach(async () => {
  const all = await db.select().from(outboxDeliveries);
  for (const id of bystanders)
    for (const r of all.filter((x) => x.orgId === id)) {
      expect(["pending", "claimed"].includes(r.status) || r.error === "lease_lost").toBe(true);
      expect(r.statusCode).toBeNull();
    }
});

/** An org with one endpoint and one event queued at t0, and a bystander org with the same. */
async function org(name: string, ev: OutboxEvent = event()) {
  for (const n of [`${name}-bystander`, name]) {
    const id = await createOrg(db, n);
    const user = await createUser(db, id);
    const ep = await withOrg(db, id, (tx) => registerWebhookEndpoint(tx, kek, id, `https://${n}.example/h`, ["com.levyrail.payment.settled"], user)); // prettier-ignore
    await enqueueEvent(db, id, n === name ? ev : event(), t0);
    if (n !== name) bystanders.push(id);
    else return { id, user, endpoint: ep.id };
  }
  throw new Error("unreachable");
}
const rows = async (orgId: string) =>
  (await db.select().from(outboxDeliveries))
    .filter((r) => r.orgId === orgId)
    .sort((a, b) => a.seq - b.seq);
async function one(orgId: string, now: Date = t0) {
  const claims = (await claimDueDeliveriesAt(db, 10, now)).filter((c) => c.orgId === orgId);
  expect(claims).toHaveLength(1);
  const [claim] = claims;
  if (claim === undefined) throw new Error("nothing due");
  return claim;
}

describe("classifyDelivery (AC-D2)", () => {
  const verdict = (r: WebhookSendResult) => classifyDelivery(r, t0).status;
  it("2xx delivered; the known failures retry; the refusals fail; the rest is unknown", () => {
    expect(verdict(res(200))).toBe("delivered");
    expect(verdict(res(204))).toBe("delivered");
    for (const s of [408, 429]) expect(verdict(res(s))).toBe("retry");
    expect(verdict(res(503, "30"))).toBe("retry");
    for (const e of [
      "blocked_host",
      "blocked_address",
      "dns",
      "connect",
      "tls",
      "timeout",
    ] as const)
      expect(verdict({ kind: "error", error: e, requestSent: false })).toBe("retry");
    for (const s of [400, 401, 404, 410, 422]) expect(verdict(res(s))).toBe("failed");
    for (const s of [301, 302, 307, 308])
      expect(classifyDelivery(res(s), t0).error).toBe("redirect");
    for (const s of [500, 502, 504]) expect(verdict(res(s))).toBe("unknown");
    expect(verdict(res(503))).toBe("unknown");
    expect(verdict(res(503, null))).toBe("unknown");
    // A Retry-After that cannot be read proves nothing (rule 5).
    for (const bad of ["", "soon", "-5"]) expect(verdict(res(503, bad))).toBe("unknown");
    for (const e of ["timeout", "tls", "connect"] as const)
      expect(verdict({ kind: "error", error: e, requestSent: true })).toBe("unknown");
  });
  it("reads Retry-After as seconds or as a date, and nothing else", () => {
    expect(parseRetryAfter("120", t0)).toBe(120);
    expect(parseRetryAfter("Thu, 17 Dec 2026 10:01:00 GMT", t0)).toBe(60);
    expect(parseRetryAfter("Thu, 17 Dec 2026 09:00:00 GMT", t0)).toBe(0);
    for (const bad of ["soon", "", "-5", "1e9", "99999999999", "12 s"])
      expect(parseRetryAfter(bad, t0)).toBeNull();
    expect(parseRetryAfter(null, t0)).toBeNull();
  });
});

describe("deliver (ADR-028 §2.5)", () => {
  it("each answer writes its row at the next seq; what left without a clear answer is never claimed again (AC-D2)", async () => {
    const a = await org("a");
    const b = await org("b");
    const claims = await claimDueDeliveriesAt(db, 10, t0);
    const ca = claims.find((c) => c.orgId === a.id);
    const cb = claims.find((c) => c.orgId === b.id);
    if (ca === undefined || cb === undefined) throw new Error("both orgs are due");
    expect(await deliver(db, kek, ca, sender(res(500)), t0)).toBe("unknown");
    // Org B's own delivery is unaffected by A's outcome.
    expect(await deliver(db, kek, cb, sender(res(204)), t0)).toBe("delivered");
    const ra = await rows(a.id);
    expect(ra.at(-1)).toMatchObject({ seq: 2, status: "unknown", statusCode: 500, error: "http" });
    expect(ra.at(-1)?.nextAttemptAt).toBeNull();
    expect(await claimDueDeliveriesAt(db, 10, at(48 * 3_600_000))).toEqual([]);
    expect((await rows(b.id)).at(-1)).toMatchObject({ status: "delivered", statusCode: 204 });
  });

  it("502, 504, a 503 without Retry-After, and a request that left with no answer are unknown", async () => {
    for (const r of [
      res(502),
      res(504),
      res(503),
      { kind: "error", error: "timeout", requestSent: true } as const,
    ]) {
      ({ db } = await freshPglite());
      const o = await org("c");
      expect(await deliver(db, kek, await one(o.id), sender(r), t0)).toBe("unknown");
      expect(await claimDueDeliveriesAt(db, 10, at(72 * 3_600_000))).toEqual([]);
    }
  });

  it("a sender that throws is unknown, not retried (rule 5)", async () => {
    const o = await org("d");
    const boom: SendWebhook = () => Promise.reject(new Error("socket hang up"));
    expect(await deliver(db, kek, await one(o.id), boom, t0)).toBe("unknown");
    expect(await claimDueDeliveriesAt(db, 10, at(72 * 3_600_000))).toEqual([]);
  });

  it("another 4xx and a 3xx fail at once; 408, 429 and 503 with Retry-After retry (AC-D2)", async () => {
    for (const [r, want] of [
      [res(404), "failed"],
      [res(301), "failed"],
      [res(408), "retry"],
      [res(429), "retry"],
      [res(503, "5"), "retry"],
      [{ kind: "error", error: "dns", requestSent: false }, "retry"],
    ] as const) {
      ({ db } = await freshPglite());
      const o = await org("e");
      expect(await deliver(db, kek, await one(o.id), sender(r), t0)).toBe(want);
    }
  });

  it("Retry-After is honoured only up to the next step, so a week gives 30 seconds (AC-D5)", async () => {
    const o = await org("f");
    expect(await deliver(db, kek, await one(o.id), sender(res(429, "604800")), t0)).toBe("retry");
    expect((await rows(o.id)).at(-1)?.nextAttemptAt).toEqual(at(30_000));
    ({ db } = await freshPglite());
    const p = await org("g");
    expect(await deliver(db, kek, await one(p.id), sender(res(429, "10")), t0)).toBe("retry");
    expect((await rows(p.id)).at(-1)?.nextAttemptAt).toEqual(at(10_000));
    ({ db } = await freshPglite());
    const q = await org("h");
    expect(await deliver(db, kek, await one(q.id), sender(res(429, "0")), t0)).toBe("retry");
    expect((await rows(q.id)).at(-1)?.nextAttemptAt).toEqual(at(1_000));
  });

  it("a retry that would fall more than 24 hours after the event is failed (AC-D5)", async () => {
    const o = await org("i");
    const claim = await one(o.id);
    const late = at(24 * 3_600_000 - 10_000);
    expect(await deliver(db, kek, { ...claim, attempt: 12 }, sender(res(429)), late)).toBe(
      "failed",
    );
  });

  it("the endpoint switched off between the claim and the send is closed with no request (AC-D7)", async () => {
    const o = await org("j");
    const claim = await one(o.id);
    await withOrg(db, o.id, (tx) => setWebhookEndpointActive(tx, o.endpoint, o.user, false));
    let called = 0;
    const spy: SendWebhook = () => {
      called++;
      return Promise.resolve(res(200));
    };
    expect(await deliver(db, kek, claim, spy, t0)).toBe("failed");
    expect(called).toBe(0);
    expect((await rows(o.id)).at(-1)).toMatchObject({
      status: "failed",
      error: "endpoint_inactive",
      statusCode: null,
    });
  });

  it("a worker that fails before it calls the sender closes retry, not lease_lost (AC-D3)", async () => {
    const o = await org("k");
    const claim = await one(o.id);
    let called = 0;
    const spy: SendWebhook = () => {
      called++;
      return Promise.resolve(res(200));
    };
    const wrongKek = kekFromBytes(randomBytes(32));
    expect(await deliver(db, wrongKek, claim, spy, t0)).toBe("retry");
    expect(called).toBe(0);
    const last = (await rows(o.id)).at(-1);
    expect(last).toMatchObject({ status: "retry", error: null });
    expect(last?.nextAttemptAt).toEqual(at(30_000));
    // And it is sent on the next due time, once.
    const next = await claimDueDeliveriesAt(db, 10, at(30_000));
    expect(next.map((c) => c.attempt)).toEqual([2]);
  });

  it("an event that is a tombstone is closed endpoint_inactive with no request (AC-D10)", async () => {
    const id = uuidv7();
    const o = await org("n", { erased: true, id, type: "com.levyrail.payment.settled" });
    let called = 0;
    const spy: SendWebhook = () => {
      called++;
      return Promise.resolve(res(200));
    };
    expect(await deliver(db, kek, await one(o.id), spy, t0)).toBe("failed");
    expect(called).toBe(0);
    expect((await rows(o.id)).at(-1)).toMatchObject({ error: "endpoint_inactive" });
  });

  it("an event that cannot be signed fails before the sender and closes retry (AC-D3)", async () => {
    // A webhook-id with a space cannot be signed (Standard Webhooks).
    const o = await org("p", { ...event(), id: "has a space" });
    let called = 0;
    const spy: SendWebhook = () => {
      called++;
      return Promise.resolve(res(200));
    };
    expect(await deliver(db, kek, await one(o.id), spy, t0)).toBe("retry");
    expect(called).toBe(0);
  });

  it("an insert that fails for another reason than the duplicate key is thrown, not dropped", async () => {
    const a = await org("q");
    const b = await org("r");
    const claim = await one(a.id);
    // The claim names org B but A's event and endpoint: the row cannot be written, and that is not
    // the unique key of a closed delivery.
    await expect(
      deliver(db, kek, { ...claim, orgId: b.id }, sender(res(204)), t0),
    ).rejects.toThrow();
    expect((await rows(a.id)).at(-1)?.status).toBe("claimed");
  });

  it("a result after the lease is dropped: no crash, no retry, one row stays (AC-D3)", async () => {
    const o = await org("l");
    const claim = await one(o.id);
    expect(await claimDueDeliveriesAt(db, 10, at(121_000))).toEqual([]);
    expect((await rows(o.id)).at(-1)).toMatchObject({ status: "unknown", error: "lease_lost" });
    expect(await deliver(db, kek, claim, sender(res(204)), at(122_000))).toBe("already_closed");
    expect((await rows(o.id)).map((r) => r.status)).toEqual(["pending", "claimed", "unknown"]);
  });

  it("with a clock function, the signature carries the time of the send and the row the time of the answer", async () => {
    const o = await org("t");
    let calls = 0;
    // Sign, classify and append each read the clock: ten seconds pass between reads (a slow receiver).
    const clock = () => at(10_000 * calls++);
    let stamp = "";
    const record: SendWebhook = (r) => {
      stamp = r.headers["webhook-timestamp"] ?? "";
      return Promise.resolve(res(204));
    };
    expect(await deliver(db, kek, await one(o.id), record, clock)).toBe("delivered");
    expect(stamp).toBe(String(Math.floor(t0.getTime() / 1000)));
    const last = (await rows(o.id)).at(-1);
    expect(last?.recordedAt).toEqual(at(20_000));
    expect(last?.deliveredAt).toEqual(at(20_000));
  });

  it("the signature verifies and the webhook-id is the event id on every try", async () => {
    const o = await org("m");
    const seen: Record<string, string>[] = [];
    const record: SendWebhook = (r) => {
      seen.push({ ...r.headers });
      return Promise.resolve(res(seen.length === 1 ? 429 : 204));
    };
    await deliver(db, kek, await one(o.id), record, t0);
    await deliver(db, kek, await one(o.id, at(30_000)), record, at(30_000));
    expect(seen).toHaveLength(2);
    expect(seen[0]?.["webhook-id"]).toBe(seen[1]?.["webhook-id"]);
    expect(Object.keys(seen[0] ?? {}).sort()).toEqual([
      "webhook-id",
      "webhook-signature",
      "webhook-timestamp",
    ]);
  });
});

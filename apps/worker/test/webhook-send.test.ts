// ADR-028 §2.5 (the pass): what one pass of the webhook sender does with the claims it takes. The
// database functions are replaced; the pass under test is the real one.
import { expect, it, vi } from "vitest";

const claimDueDeliveries = vi.fn();
const deliver = vi.fn();
vi.mock("@levyrail/db", () => ({ claimDueDeliveries, deliver }));
vi.mock("@levyrail/bounded-http", () => ({ boundedPostWebhook: vi.fn() }));

const { sendWebhooks, WEBHOOK_LEASE_GUARD_MS, WEBHOOK_PARALLEL } =
  await import("../src/webhook-send.js");
type Deps = Parameters<typeof sendWebhooks>[0];

const claim = (i: number, org = i % 2 === 0 ? "org-a" : "org-b") => ({
  deliveryId: `d${String(i)}`,
  orgId: org,
  outboxEventId: `e${String(i)}`,
  endpointId: `p${String(i)}`,
  seq: 1,
  attempt: 1,
});
const deps = (send: Deps["send"], now?: () => Date): Deps =>
  ({ db: {}, kek: {}, send, ...(now === undefined ? {} : { now }) }) as unknown as Deps;
const sent = { kind: "response", status: 204, retryAfter: null } as const;

it("counts every outcome of both orgs, and a delivery whose answer cannot be written is only counted", async () => {
  claimDueDeliveries.mockResolvedValue([1, 2, 3, 4, 5, 6, 7].map((i) => claim(i)));
  const outcomes = [
    "delivered",
    "retry",
    "failed",
    "unknown",
    "already_closed",
    new Error("pool timeout"),
    "delivered",
  ];
  let n = 0;
  deliver.mockImplementation(() => {
    const o = outcomes[n++];
    return o instanceof Error ? Promise.reject(o) : Promise.resolve(o);
  });
  const r = await sendWebhooks(deps(() => Promise.resolve(sent)));
  // `Promise.all` instead of a per-delivery catch would reject the whole pass and lose these counts.
  expect(r).toEqual({
    delivered: 2,
    retry: 1,
    failed: 1,
    unknown: 1,
    alreadyClosed: 1,
    unrecorded: 1,
  });
});

it("never has more than the pass's parallelism in flight, and every claim is handled once", async () => {
  claimDueDeliveries.mockResolvedValue(Array.from({ length: 20 }, (_, i) => claim(i)));
  let inFlight = 0;
  let peak = 0;
  const seen = new Set<string>();
  deliver.mockImplementation(async (_db: unknown, _kek: unknown, c: { deliveryId: string }) => {
    seen.add(c.deliveryId);
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return "delivered";
  });
  const r = await sendWebhooks(deps(() => Promise.resolve(sent)));
  expect(peak).toBe(WEBHOOK_PARALLEL);
  expect(seen.size).toBe(20);
  expect(r.delivered).toBe(20);
});

it("a request is not made once the lease guard has passed since the claim; the answer is a known failure that left nothing", async () => {
  claimDueDeliveries.mockResolvedValue([claim(1), claim(2)]);
  let t = Date.parse("2026-12-17T10:00:00Z");
  const post = vi.fn(() => Promise.resolve(sent));
  const answers: unknown[] = [];
  deliver.mockImplementation(
    async (
      _db: unknown,
      _kek: unknown,
      c: { deliveryId: string },
      send: (r: object) => Promise<unknown>,
    ) => {
      // The first delivery reaches the sender in time; the second one after the guard.
      if (c.deliveryId === "d2") t += WEBHOOK_LEASE_GUARD_MS + 1;
      answers.push(await send({ url: "https://a.example/h", headers: {}, body: "{}" }));
      return "retry";
    },
  );
  await sendWebhooks(deps(post, () => new Date(t)));
  expect(post).toHaveBeenCalledTimes(1);
  expect(answers[1]).toEqual({ kind: "error", error: "timeout", requestSent: false });
});

it("a stop in the middle of a pass: no new request leaves, and what was not sent says so", async () => {
  claimDueDeliveries.mockResolvedValue(Array.from({ length: 12 }, (_, i) => claim(i)));
  let stop = false;
  const post = vi.fn(() => {
    stop = true;
    return Promise.resolve(sent);
  });
  const answers: unknown[] = [];
  deliver.mockImplementation(
    async (_db: unknown, _kek: unknown, _c: unknown, send: (r: object) => Promise<unknown>) => {
      answers.push(await send({ url: "https://a.example/h", headers: {}, body: "{}" }));
      return "retry";
    },
  );
  await sendWebhooks({ ...deps(post), stopped: () => stop });
  expect(post).toHaveBeenCalledTimes(1);
  expect(answers).toHaveLength(12);
  expect(answers.slice(1)).toEqual(
    Array(11).fill({ kind: "error", error: "timeout", requestSent: false }),
  );
});

it("stopped before the pass: nothing is claimed", async () => {
  claimDueDeliveries.mockClear();
  await sendWebhooks({ ...deps(() => Promise.resolve(sent)), stopped: () => true });
  expect(claimDueDeliveries).not.toHaveBeenCalled();
});

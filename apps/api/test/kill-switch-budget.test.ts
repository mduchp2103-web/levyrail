// Issue #542 item 2 (docs/lev-012/spec.md §5.1): `POST /v1/kill-switch` alone gets the request
// budget `max(timeoutMs, killSwitchWaitMs + 2 s)`, so that the setter's own answer comes before
// the anonymous time-out; every other request keeps the ordinary budget.
// No tenant data is read: the database of this app never answers.
import { expect, it } from "vitest";
import { type ApiDeps, createApp } from "../src/index.js";
import { KILL_SWITCH_MARGIN_MS, killSwitchBudgetMs } from "../src/deps.js";

/** A database handle on which every call, chained or awaited, never settles. */
const hanging: unknown = new Proxy(function hang() {}, {
  get: (_target, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
});

const app = (extra: Partial<ApiDeps>) =>
  createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    ...extra,
  } as unknown as ApiDeps);

const send = (a: ReturnType<typeof createApp>, method: string, path: string) =>
  a.request(path, {
    method,
    headers: {
      Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}`,
      "Content-Type": "application/json",
    },
    ...(method === "GET" ? {} : { body: "{}" }),
  });

/** Milliseconds until the request is answered, and its status. */
const timed = async (res: Response | Promise<Response>): Promise<[number, number]> => {
  const start = performance.now();
  const r = await res;
  return [performance.now() - start, r.status];
};

it("the formula: max(timeoutMs, killSwitchWaitMs + 2 s); the ordinary budget when the wait is not configured", () => {
  expect(KILL_SWITCH_MARGIN_MS).toBe(2_000);
  expect(killSwitchBudgetMs({ timeoutMs: 10_000, killSwitchWaitMs: 20_000 })).toBe(22_000);
  expect(killSwitchBudgetMs({ killSwitchWaitMs: 20_000 })).toBe(22_000);
  expect(killSwitchBudgetMs({ timeoutMs: 10_000, killSwitchWaitMs: 500 })).toBe(10_000);
  expect(killSwitchBudgetMs({ timeoutMs: 60_000, killSwitchWaitMs: 60_000 })).toBe(62_000);
  expect(killSwitchBudgetMs({ timeoutMs: 1_000 })).toBe(1_000);
  expect(killSwitchBudgetMs({})).toBe(10_000);
});

it("POST /v1/kill-switch lives for its own budget; every other request, GET /v1/kill-switch included, keeps the ordinary one", async () => {
  const a = app({ timeoutMs: 50, killSwitchWaitMs: 300 }); // setter budget 2 300 ms
  for (const [method, path] of [
    ["GET", "/v1/kill-switch"],
    ["POST", "/v1/actions"],
    ["POST", "/v1/kill-switch/"],
    ["POST", "/v1/kill-switch/x"],
  ] as const) {
    const [ms, status] = await timed(send(a, method, path));
    expect([method, path, status === 503 || status === 404, ms < 1_000]).toEqual([
      method,
      path,
      true,
      true,
    ]);
  }
  const [ms, status] = await timed(send(a, "POST", "/v1/kill-switch"));
  expect(status).toBe(503);
  // Not answered at the ordinary 50 ms, answered at about 2 300 ms.
  expect(ms).toBeGreaterThanOrEqual(2_250);
  expect(ms).toBeLessThan(4_000);
}, 10_000);

it("without a configured wait the setter has the ordinary budget (an app built without start-up configuration)", async () => {
  const [ms, status] = await timed(send(app({ timeoutMs: 50 }), "POST", "/v1/kill-switch"));
  expect(status).toBe(503);
  expect(ms).toBeLessThan(1_000);
});

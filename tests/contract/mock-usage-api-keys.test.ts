// Issue #2094: the contract mock serves `api_keys` in `GET /v1/usage` as the route does (#2073):
// to a person's key, never to an agent key (least disclosure, ADR-032 §3.8), and `live` counts the
// org's keys. Two keys of each kind, so one principal's view never stands in for the org's.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "./mock/server.js";

const AGENT_1 = mockKey("agent", 1);
const AGENT_2 = mockKey("agent", 2);
const HUMAN_1 = mockKey("human", 1);
const HUMAN_2 = mockKey("human", 2);

let mock: MockLevyrail;
let base: string;
beforeAll(async () => {
  mock = new MockLevyrail({ maxLiveKeys: 3 });
  base = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const usage = async (key: string) => {
  const r = await fetch(`${base}/v1/usage`, { headers: { authorization: `Bearer ${key}` } });
  expect(r.status).toBe(200);
  return (await r.json()) as Record<string, unknown>;
};

describe("GET /v1/usage on the mock: api_keys is a person's view", () => {
  it("is absent for either agent key", async () => {
    expect(await usage(AGENT_1)).not.toHaveProperty("api_keys");
    expect(await usage(AGENT_2)).not.toHaveProperty("api_keys");
  });

  it("is present for a person's key, with the configured limit and the org's live keys", async () => {
    expect((await usage(HUMAN_1)).api_keys).toEqual({ limit: 3, live: 3 });
    expect((await usage(HUMAN_2)).api_keys).toEqual({ limit: 3, live: 4 });
  });

  it("counts a key once however often it calls, and live may exceed the limit", async () => {
    await usage(AGENT_1);
    expect((await usage(HUMAN_1)).api_keys).toEqual({ limit: 3, live: 4 });
  });
});

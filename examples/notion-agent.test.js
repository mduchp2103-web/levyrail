import { expect, it, vi } from "vitest";
import { createClient } from "../packages/sdk-ts/src/index.js";
import { MockLevyrail, mockKey } from "../tests/contract/mock/server.js";
import { runAction } from "./typescript-sdk/run.js";
import { pageIdOf, update } from "./notion-agent/run.js";

const PAGE = "59833787-2cf9-4fdf-8782-e53db20768a5";
const base = { pageId: PAGE, property: "Status", value: "Done", token: "fixture-token" };

it("Notion: the page id is the hyphenated lower-case UUID, from either spelling", () => {
  expect(pageIdOf(PAGE.replaceAll("-", "").toUpperCase())).toBe(PAGE);
  expect(pageIdOf(PAGE)).toBe(PAGE);
  for (const bad of ["", "not-a-page", `${PAGE}0`, "https://notion.so/Page-59833787"])
    expect(() => pageIdOf(bad)).toThrow();
});

it("Notion: the proposal carries the page and the one property, nothing of the token", () => {
  const { proposal } = update({ ...base, account: "11111111-1111-4111-8111-111111111111" });
  expect(proposal).toMatchObject({
    type: "notion.update_page",
    payload: {
      page_id: PAGE,
      properties: { Status: "Done" },
      account: "11111111-1111-4111-8111-111111111111",
    },
    estimate: { amount_micros: "0", currency: "USD" },
  });
  expect(JSON.stringify(proposal)).not.toContain("fixture-token");
  expect(update(base).proposal.payload).not.toHaveProperty("account");
});

it("Notion: refuses a property type and a value Levyrail would refuse", () => {
  expect(() => update({ ...base, propertyType: "select" })).toThrow();
  expect(() => update({ ...base, value: "x".repeat(2001) })).toThrow();
  expect(() => update({ ...base, property: "" })).toThrow();
});

it("Notion: waits for a person, then makes one PATCH to api.notion.com with its own token", async () => {
  const mock = new MockLevyrail({ decision: "REQUIRE_APPROVAL" });
  const baseUrl = await mock.start();
  try {
    const agent = createClient({ baseUrl, apiKey: mockKey("agent", 1) });
    const human = createClient({ baseUrl, apiKey: mockKey("human", 1) });
    const announced = Promise.withResolvers();
    const n = update({ ...base, propertyType: "title" });
    const request = vi.fn(() => Promise.resolve(new globalThis.Response("{}", { status: 200 })));
    const job = runAction(agent, n.proposal, {
      work: () => n.work(request),
      announced: announced.resolve,
      requireHuman: true,
      waitMs: 10,
    });
    const id = await announced.promise;
    expect(request).not.toHaveBeenCalled();
    const pending = await human.actions.get(id);
    await human.actions.decide(id, { decision: "approve", snapshot_hash: pending.snapshot_hash });
    await job;
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(`https://api.notion.com/v1/pages/${PAGE}`);
    expect(init).toMatchObject({ method: "PATCH", redirect: "error" });
    expect(init.headers.Authorization).toBe("Bearer fixture-token");
    expect(JSON.parse(init.body)).toEqual({
      properties: { Status: { title: [{ text: { content: "Done" } }] } },
    });
  } finally {
    await mock.stop();
  }
});

it("Notion: a refused write is reported as unknown, with no second attempt", async () => {
  const mock = new MockLevyrail({ decision: "REQUIRE_APPROVAL" });
  const baseUrl = await mock.start();
  try {
    const agent = createClient({ baseUrl, apiKey: mockKey("agent", 1) });
    const human = createClient({ baseUrl, apiKey: mockKey("human", 1) });
    const announced = Promise.withResolvers();
    const n = update(base);
    const request = vi.fn(() => Promise.resolve(new globalThis.Response("{}", { status: 500 })));
    const job = runAction(agent, n.proposal, {
      work: () => n.work(request),
      announced: announced.resolve,
      requireHuman: true,
      waitMs: 10,
    });
    const settled = job.then(
      () => "done",
      (e) => String(e),
    );
    const id = await announced.promise;
    const pending = await human.actions.get(id);
    await human.actions.decide(id, { decision: "approve", snapshot_hash: pending.snapshot_hash });
    expect(await settled).toContain("Notion returned 500");
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    await mock.stop();
  }
});

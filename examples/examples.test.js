import { expect, it, vi } from "vitest";
import { createHttpHandler } from "../packages/mcp-server/src/index.js";
import { createClient } from "../packages/sdk-ts/src/index.js";
import { MockLevyrail, mockKey } from "../tests/contract/mock/server.js";
import { demoProposal, runAction } from "./typescript-sdk/run.js";
import { publishing } from "./wordpress-agent/run.js";

async function fixture(use) {
  const mock = new MockLevyrail({ decision: "REQUIRE_APPROVAL" });
  const baseUrl = await mock.start();
  const agentKey = mockKey("agent", 1);
  const agent = createClient({ baseUrl, apiKey: agentKey });
  const human = createClient({ baseUrl, apiKey: mockKey("human", 1) });
  const approve = async (id) => {
    const pending = await human.actions.get(id);
    expect(pending.status.authorization).toBe("PENDING");
    await human.actions.decide(id, { decision: "approve", snapshot_hash: pending.snapshot_hash });
  };
  try {
    await use({ mock, baseUrl, agent, agentKey, approve });
  } finally {
    await mock.stop();
  }
}

it("TypeScript SDK: waits for a separate person, executes a no-op, reports and reads the receipt", async () => {
  await fixture(async ({ mock, agent, approve }) => {
    const announced = Promise.withResolvers();
    const work = vi.fn(() => Promise.resolve());
    const job = runAction(agent, demoProposal(), {
      work,
      announced: announced.resolve,
      waitMs: 10,
    });
    const id = await announced.promise;
    expect(work).not.toHaveBeenCalled();
    await approve(id);
    const receipt = await job;
    expect(work).toHaveBeenCalledTimes(1);
    expect(receipt.action_id).toBe(id);
    expect(receipt.evidence_level).toBe("self_reported");
    expect(mock.actions.get(id)?.execution).toBe("SUCCEEDED");
  });
});

it("WordPress: makes one approved request and asks for an independent read", async () => {
  await fixture(async ({ agent, approve }) => {
    const announced = Promise.withResolvers();
    const wp = publishing({
      origin: "https://wp.example.test",
      postId: "12",
      publicUrl: "https://wp.example.test/sample",
      marker: "Sample draft",
      username: "fixture",
      password: "fixture-password",
    });
    const request = vi.fn(() => Promise.resolve(new globalThis.Response(null, { status: 200 })));
    const job = runAction(agent, wp.proposal, {
      work: () => wp.work(request),
      announced: announced.resolve,
      requireHuman: true,
      waitMs: 10,
    });
    const id = await announced.promise;
    expect(request).not.toHaveBeenCalled();
    await approve(id);
    const receipt = await job;
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe("https://wp.example.test/wp-json/wp/v2/posts/12");
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: '{"status":"publish"}',
    });
    expect(receipt.verification).toMatchObject({
      planned_checks: ["http_check"],
      status: "NOT_CHECKED",
    });
  });
});

it("Claude MCP: walks the six-tool HTTP contract with a scripted agent", async () => {
  await fixture(async ({ baseUrl, agentKey, approve }) => {
    const handler = createHttpHandler({ baseUrl, allowedOrigins: [], port: 0 });
    const send = async (method, params) => {
      const response = await handler(
        new globalThis.Request("https://mcp.example.test/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${agentKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()).result;
    };
    const call = async (name, args) => {
      const result = await send("tools/call", { name, arguments: args });
      expect(result.isError).toBeUndefined();
      return JSON.parse(result.content[0].text);
    };
    const { tools } = await send("tools/list", {});
    expect(tools.map(({ name }) => name).sort()).toEqual([
      "check_budget",
      "get_action",
      "get_receipt",
      "list_actions",
      "propose_action",
      "report_result",
    ]);
    expect(await call("check_budget", {})).toMatchObject({ currency: "USD" });
    const { action_id } = await call("propose_action", demoProposal());
    await approve(action_id);
    expect(await call("get_receipt", { action_id })).toMatchObject({
      authorization: { status: "AUTHORIZED" },
    });
    expect(await call("report_result", { action_id, outcome: "succeeded" })).toMatchObject({
      execution_status: "SUCCEEDED",
    });
    expect(await call("get_receipt", { action_id })).toMatchObject({
      evidence_level: "self_reported",
    });
  });
});

it("Claude MCP: reads pending actions one page at a time without making a decision", async () => {
  await fixture(async ({ baseUrl, agent, agentKey }) => {
    const first = await agent.actions.propose(demoProposal());
    const second = await agent.actions.propose({
      ...demoProposal(),
      payload: { summary: "Another demo task" },
    });
    const handler = createHttpHandler({ baseUrl, allowedOrigins: [], port: 0 });
    const read = async (name, args) => {
      const request = new globalThis.Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${agentKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const response = await handler(request);
      expect(response.status).toBe(200);
      const { result } = await response.json();
      expect(result.isError).toBeUndefined();
      return JSON.parse(result.content[0].text);
    };
    const page = await read("list_actions", { limit: 1 });
    expect(page.data).toHaveLength(1);
    expect(page.next_cursor).toEqual(expect.any(String));
    const { action_id } = page.data[0];
    expect(await read("get_action", { action_id })).toMatchObject({
      action_id,
      status: { authorization: "PENDING" },
    });
    const next = await read("list_actions", { limit: 1, cursor: page.next_cursor });
    expect(next.data).toHaveLength(1);
    expect(next.next_cursor).toBeNull();
    expect([action_id, next.data[0].action_id].sort()).toEqual(
      [first.action_id, second.action_id].sort(),
    );
    expect(next.data[0].status.authorization).toBe("PENDING");
  });
});

import { expect, it } from "vitest";
import { createHttpHandler } from "../../packages/mcp-server/src/index.js";
import { MockLevyrail, mockKey } from "../contract/mock/server.js";

it("keeps concurrent MCP requests bound to their bearer and exports only agent tools", async () => {
  const api = new MockLevyrail();
  const baseUrl = await api.start();
  try {
    const origin = "https://agent.example.test";
    const handler = createHttpHandler({ baseUrl, allowedOrigins: [origin], port: 0 });
    const [a, b] = [mockKey("agent", 1), mockKey("agent", 2)];
    const request = (method: string, params: unknown, key?: string, from = origin) =>
      handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: from,
            ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      );
    const call = async (name: string, args: unknown, key: string) => {
      const r = await request("tools/call", { name, arguments: args }, key);
      expect(r.status).toBe(200);
      return ((await r.json()) as { result: { isError?: boolean; content: { text: string }[] } })
        .result;
    };
    expect((await request("tools/list", {}, undefined)).status).toBe(401);
    expect((await request("tools/list", {}, "bad-format")).status).toBe(401);
    expect((await request("tools/list", {}, a, "https://other.example.test")).status).toBe(403);
    const listed = await request("tools/list", {}, a);
    expect(listed.status).toBe(200);
    const names = ((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools;
    expect(names.map(({ name }) => name).sort()).toEqual([
      "check_budget",
      "get_receipt",
      "propose_action",
      "report_result",
    ]);
    expect((await call("check_budget", {}, "lr_test_unknown_fixture")).isError).toBe(true);
    const proposed = await call(
      "propose_action",
      {
        type: "http.request",
        payload: { method: "POST", url: "https://api.example.test/order", summary: "fixture" },
        estimate: { amount_micros: "0", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      a,
    );
    const { action_id } = JSON.parse(proposed.content[0]?.text ?? "{}") as { action_id?: string };
    expect(action_id).toBeDefined();
    const [own, other] = await Promise.all([
      call("get_receipt", { action_id }, a),
      call("get_receipt", { action_id }, b),
    ]);
    expect(own.isError).toBeFalsy();
    expect(other.isError).toBe(true);
  } finally {
    await api.stop();
  }
});

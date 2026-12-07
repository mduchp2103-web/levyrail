import { expect, it, vi } from "vitest";
import { createHttpHandler, DEFAULT_RATE } from "../../packages/mcp-server/src/index.js";
import { describePg } from "../../packages/db/test/pg.js";
import { MockLevyrail, mockKey } from "../contract/mock/server.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, proposeDelegated } from "../critical/delegated.js";

it("keeps concurrent MCP requests isolated by agent and exports only agent tools", async () => {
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
    expect(JSON.parse(other.content[0]?.text ?? "{}")).toMatchObject({
      code: "not_found",
      status: 404,
    });
  } finally {
    await api.stop();
  }
});

describePg("MCP with two real organizations on a shared address", () => {
  const fixture = useApiFixture();

  it("scopes receipts by organization and a key refusal leaves the other key's quota intact", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const ids = await Promise.all([
      proposeDelegated(f, "A", "receipt-a"),
      proposeDelegated(f, "B", "receipt-b"),
    ]);
    const keys = await Promise.all([
      f.key(f.A.org, ["receipts:read"], { userId: f.A.user }),
      f.key(f.B.org, ["receipts:read"], { userId: f.B.user }),
    ]);
    const apiFetch = vi.fn<typeof fetch>((input, init) =>
      Promise.resolve(f.app.fetch(new Request(input, init))),
    );
    vi.stubGlobal("fetch", apiFetch);
    try {
      const mcp = createHttpHandler(
        { baseUrl: "https://api.example.test", allowedOrigins: [], port: 0 },
        { rate: { ...DEFAULT_RATE, perKey: 2, perIp: 5, perIpAnonymous: 2 }, now: () => 10_000 },
      );
      const receipt = (key: string, id: string) =>
        mcp(
          new Request("https://mcp.example.test/mcp", {
            method: "POST",
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_receipt", arguments: { action_id: id } },
            }),
          }),
          { remoteAddress: "192.0.2.10" },
        );
      const body = async (res: Response) => {
        expect(res.status).toBe(200);
        const { result } = (await res.json()) as {
          result: { isError?: boolean; content: [{ text: string }] };
        };
        return { isError: result.isError, payload: JSON.parse(result.content[0].text) as unknown };
      };
      expect(await body(await receipt(keys[0], ids[0]))).toMatchObject({ isError: undefined });
      expect(await body(await receipt(keys[0], ids[1]))).toMatchObject({
        isError: true,
        payload: { code: "not_found", status: 404 },
      });
      const forwarded = apiFetch.mock.calls.length;
      expect((await receipt(keys[0], ids[0])).status).toBe(429);
      expect(apiFetch).toHaveBeenCalledTimes(forwarded);
      expect(await body(await receipt(keys[1], ids[1]))).toMatchObject({ isError: undefined });
      expect(await body(await receipt(keys[1], ids[0]))).toMatchObject({
        isError: true,
        payload: { code: "not_found", status: 404 },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

import { ActionStatusV1, ListActionsResponse } from "@levyrail/contracts/api";
import { expect, it, vi } from "vitest";
import { describePg } from "../../packages/db/test/pg.js";
import { createHttpHandler } from "../../packages/mcp-server/src/index.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, proposeDelegated, type Side } from "../critical/delegated.js";

describePg("MCP read tools preserve the PostgreSQL-backed public API boundary", () => {
  const fixture = useApiFixture();

  it("returns one page verbatim and keeps private storage values out of both tools", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const marker = "private-payload-canary";
    const sides: readonly Side[] = ["A", "B"];
    const cases = [];
    for (const side of sides) {
      const readKey = await f.key(f[side].org, ["actions:read"], { agentId: f[side].agent });
      const ids = await Promise.all([
        proposeDelegated(f, side, `${marker}-${side}-1`),
        proposeDelegated(f, side, `${marker}-${side}-2`),
      ]);
      cases.push({ readKey, ids });
    }
    const downstream = vi.fn<typeof fetch>((input, init) =>
      Promise.resolve(f.app.fetch(new Request(input, init))),
    );
    vi.stubGlobal("fetch", downstream);
    try {
      const mcp = createHttpHandler({
        baseUrl: "https://api.example.test",
        allowedOrigins: [],
        port: 0,
      });
      for (const { readKey, ids } of cases) {
        const headers = { Authorization: `Bearer ${readKey}` };
        const direct = async (path: string): Promise<unknown> => {
          const r = await f.app.request(path, { headers });
          expect(r.status).toBe(200);
          return r.json();
        };
        const call = async (name: string, args: Record<string, unknown>, path: string) => {
          const before = downstream.mock.calls.length;
          const response = await mcp(
            new Request("https://mcp.example.test/mcp", {
              method: "POST",
              headers: { ...headers, "Content-Type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
              }),
            }),
          );
          expect(response.status).toBe(200);
          const body = await response.text();
          for (const value of [marker, f.A.org, f.B.org, f.A.agent, f.B.agent, readKey])
            expect(body).not.toContain(value);
          const rpc = JSON.parse(body) as {
            result: { isError?: boolean; content: [{ text: string }] };
          };
          expect(rpc.result.isError).toBeFalsy();
          expect(downstream).toHaveBeenCalledTimes(before + 1);
          const value: unknown = JSON.parse(rpc.result.content[0].text);
          expect(value).toEqual(await direct(path));
          return value;
        };
        const first = ListActionsResponse.parse(
          await call("list_actions", { limit: 1 }, "/v1/actions?limit=1"),
        );
        expect(first.data).toHaveLength(1);
        const id = first.data[0]?.action_id;
        if (!id || !first.next_cursor) throw new Error("Missing test page");
        expect(ids).toContain(id);
        expect(
          ActionStatusV1.parse(await call("get_action", { action_id: id }, `/v1/actions/${id}`)),
        ).toEqual(first.data[0]);
        const query = new URLSearchParams({ limit: "1", cursor: first.next_cursor });
        const second = ListActionsResponse.parse(
          await call(
            "list_actions",
            { limit: 1, cursor: first.next_cursor },
            `/v1/actions?${query.toString()}`,
          ),
        );
        expect(second.data.map((a) => a.action_id)).toEqual(ids.filter((other) => other !== id));
        expect(second.next_cursor).toBeNull();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// LEVYRAIL_MCP_VERIFY (ADR-032; deploy list, levyrail-ops #4 8014280801 point C4): auto asks the
// API's usage answer as before; on offers the two tools without asking; off never offers them.
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  createHttpHandler,
  loadConfig,
  loadHttpConfig,
  verifyModeOf,
  verifyOffered,
} from "../src/index.js";

const KEY = `lr_test_agent001_${"k".repeat(42)}A`;
const URL_ = "https://api.levyrail.com";

describe("LEVYRAIL_MCP_VERIFY", () => {
  it("is auto when unset or empty, and takes auto, on or off only", () => {
    expect(verifyModeOf({})).toBe("auto");
    expect(verifyModeOf({ LEVYRAIL_MCP_VERIFY: "" })).toBe("auto");
    for (const m of ["auto", "on", "off"] as const)
      expect(verifyModeOf({ LEVYRAIL_MCP_VERIFY: m })).toBe(m);
    for (const bad of ["ON", "true", "1", "yes", " on"])
      expect(() => verifyModeOf({ LEVYRAIL_MCP_VERIFY: bad })).toThrow(ConfigError);
  });

  it("is read by both entries, and a bad value stops either start", () => {
    expect(loadConfig({ LEVYRAIL_API_URL: URL_, LEVYRAIL_API_KEY: KEY }).verify).toBeUndefined();
    expect(
      loadHttpConfig({ LEVYRAIL_API_URL: URL_, LEVYRAIL_MCP_VERIFY: "auto" }).verify,
    ).toBeUndefined();
    expect(
      loadConfig({ LEVYRAIL_API_URL: URL_, LEVYRAIL_API_KEY: KEY, LEVYRAIL_MCP_VERIFY: "on" })
        .verify,
    ).toBe("on");
    expect(loadHttpConfig({ LEVYRAIL_API_URL: URL_, LEVYRAIL_MCP_VERIFY: "off" }).verify).toBe(
      "off",
    );
    expect(() => loadHttpConfig({ LEVYRAIL_API_URL: URL_, LEVYRAIL_MCP_VERIFY: "maybe" })).toThrow(
      ConfigError,
    );
    expect(() =>
      loadConfig({ LEVYRAIL_API_URL: URL_, LEVYRAIL_API_KEY: KEY, LEVYRAIL_MCP_VERIFY: "maybe" }),
    ).toThrow(ConfigError);
  });

  it("auto asks the API; on and off never ask", async () => {
    let asked = 0;
    const probe = (answer: boolean) => () => {
      asked += 1;
      return Promise.resolve(answer);
    };
    expect(await verifyOffered("auto", probe(true))).toBe(true);
    expect(await verifyOffered(undefined, probe(false))).toBe(false);
    expect(asked).toBe(2);
    expect(await verifyOffered("on", probe(false))).toBe(true);
    expect(await verifyOffered("off", probe(true))).toBe(false);
    expect(asked).toBe(2);
  });

  it("over HTTP, on lists the two tools with no usage call, and off hides them", async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input: RequestInfo | URL) => {
      calls.push(String(input instanceof Request ? input.url : input));
      // an API that does serve verifications: only the mode can hide the tools (review, nit 6)
      return Promise.resolve(
        Response.json({ verifications: { limit: 100, used: 0, remaining: 100, resets_at: null } }),
      );
    };
    try {
      const list = async (verify: "on" | "off") => {
        const handle = createHttpHandler({ baseUrl: URL_, allowedOrigins: [], port: 0, verify });
        const res = await handle(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }),
        );
        const body = (await res.json()) as { result: { tools: { name: string }[] } };
        return body.result.tools.map((t) => t.name);
      };
      expect(await list("on")).toEqual(expect.arrayContaining(["verify", "get_verification"]));
      const off = await list("off");
      expect(off).not.toContain("verify");
      expect(off).not.toContain("get_verification");
      expect(calls.filter((c) => c.includes("/v1/usage"))).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

import { rateLimitHit } from "@levyrail/db";
import { expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld } from "../critical/delegated.js";
import { describePg } from "./fixture.js";

vi.mock("@levyrail/db", { spy: true });

describePg("the API IP bucket for a shared MCP egress", () => {
  const fixture = useApiFixture();

  it("uses the same pre-auth IP bucket for two tenants behind one egress", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const [a, b] = await Promise.all([
      f.key(f.A.org, ["actions:read"], { agentId: f.A.agent }),
      f.key(f.B.org, ["actions:read"], { agentId: f.B.agent }),
    ]);
    const counter = vi.mocked(rateLimitHit);
    // Observe the key selection without sending a burst or mutating a real rate-limit bucket.
    counter.mockResolvedValue({
      allowed: true,
      limit: 50,
      remaining: 49,
      resetAt: new Date(Date.now() + 10_000),
    });
    try {
      const app = createApp({
        db: f.pg.app,
        apiKey: { pepper: "fixture-pepper".repeat(3) },
        rateLimit: {
          ipHashKey: "mcp-fixture-ip-hash".repeat(3),
          socketAddress: () => "192.0.2.10",
        },
      });
      for (const key of [a, b]) {
        const response = await app.request("/v1/budget", {
          headers: { Authorization: `Bearer ${key}` },
        });
        expect(response.status).toBe(200);
      }
      const ipBuckets = counter.mock.calls
        .map(([, bucket]) => bucket)
        .filter((bucket) => bucket.startsWith("ip:"));
      expect(ipBuckets).toHaveLength(2);
      expect(new Set(ipBuckets).size).toBe(1);
    } finally {
      counter.mockReset();
    }
  });
});

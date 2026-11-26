// LEV-003d (Codex review of #121): the lease is checked against the deadlines that really run —
// the WordPress adapter's fixed 10 s and the public check's configured timeout.
import { once } from "node:events";
import { createServer } from "node:net";
import { WordPressAdapter } from "@levyrail/cms-wordpress";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADAPTER_DEADLINE_MS, loadConfig } from "../src/config.js";
import { publicCheckSettings } from "../src/main.js";
import { wordPressFactory } from "../src/wordpress.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("lease against the real deadlines", () => {
  it("a small CMS timeout cannot pass with a lease too short for the adapter's 10 s", () => {
    // 3 × 1 s would fit in 20 s, but the adapter waits up to 10 s per request.
    expect(() =>
      loadConfig({ LEVYRAIL_WORKER_LEASE_SECONDS: "20", LEVYRAIL_CMS_TIMEOUT_MS: "1000" }),
    ).toThrow(/three CMS timeouts/);
    const ok = loadConfig({ LEVYRAIL_WORKER_LEASE_SECONDS: "30", LEVYRAIL_CMS_TIMEOUT_MS: "1000" });
    expect([ok.cmsTimeoutMs, ok.cmsDeadlineMs]).toEqual([1_000, 10_000]);
    expect(loadConfig({ LEVYRAIL_CMS_TIMEOUT_MS: "20000" }).cmsDeadlineMs).toBe(20_000);
  });

  it("the public-page check runs with the configured CMS timeout", () => {
    const config = loadConfig({ LEVYRAIL_CMS_TIMEOUT_MS: "12000" });
    expect(publicCheckSettings(config, {}).timeoutMs).toBe(12_000);
  });
});

describe("the adapter's real deadline", () => {
  it("matches ADAPTER_DEADLINE_MS: a server that never answers ends the read at that deadline", async () => {
    vi.stubEnv("LEVYRAIL_ENV", "development");
    vi.stubEnv("LEVYRAIL_DEV_PRIVATE_HOSTS", "localhost");
    const server = createServer(() => undefined); // accepts, never speaks TLS
    server.listen(0);
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const site = { id: "s", baseUrl: `https://localhost:${String(port)}/a`, credentialRef: "X" };
    const adapter = new WordPressAdapter({
      site,
      allowedHosts: ["localhost"],
      username: "u",
      applicationPassword: "p",
    });
    const start = Date.now();
    await expect(adapter.readPost(site, "1")).rejects.toThrow("timeout");
    const took = Date.now() - start;
    server.close();
    // If the adapter's deadline changes, this goes red and ADAPTER_DEADLINE_MS must follow.
    expect(took).toBeGreaterThanOrEqual(ADAPTER_DEADLINE_MS - 500);
    expect(took).toBeLessThan(ADAPTER_DEADLINE_MS + 2_000);
  }, 20_000);

  it("a development CA is refused unless the worker's own environment is development", () => {
    expect(() => wordPressFactory("CA", { LEVYRAIL_ENV: "production" })).toThrow(
      "dev_ca_outside_development",
    );
    expect(() => wordPressFactory("CA", {})).toThrow("dev_ca_outside_development");
    expect(() => wordPressFactory("CA", { LEVYRAIL_ENV: "development" })).not.toThrow();
  });
});

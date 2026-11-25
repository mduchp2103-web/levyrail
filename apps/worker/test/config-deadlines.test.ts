// LEV-003d (Codex review of #121): the lease is checked against the deadlines that really run —
// the WordPress adapter's fixed 10 s and the public check's configured timeout.
import { describe, expect, it } from "vitest";
import { ADAPTER_DEADLINE_MS, loadConfig } from "../src/config.js";
import { publicCheckSettings } from "../src/main.js";

describe("lease against the real deadlines", () => {
  it("a small CMS timeout cannot pass with a lease too short for the adapter's 10 s", () => {
    expect(ADAPTER_DEADLINE_MS).toBe(10_000);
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

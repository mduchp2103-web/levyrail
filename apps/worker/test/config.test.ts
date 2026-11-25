import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/index.js";

describe("worker configuration (ADR-001c §4, LEV-003 spec §1)", () => {
  it("unset LEVYRAIL_ENV is production; unknown values refuse to start", () => {
    expect(loadConfig({}).env).toBe("production");
    expect(() => loadConfig({ LEVYRAIL_ENV: "dev" })).toThrow(ConfigError);
    expect(() => loadConfig({ LEVYRAIL_ENV: "Development" })).toThrow(ConfigError);
  });

  it("dev hosts and a dev CA only in development", () => {
    for (const env of [undefined, "production", "staging", "test"]) {
      const base = env === undefined ? {} : { LEVYRAIL_ENV: env };
      expect(() => loadConfig({ ...base, LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost" })).toThrow(
        ConfigError,
      );
      expect(() => loadConfig({ ...base, NODE_EXTRA_CA_CERTS: "/ca.crt" })).toThrow(ConfigError);
    }
    const dev = loadConfig({
      LEVYRAIL_ENV: "development",
      LEVYRAIL_DEV_PRIVATE_HOSTS: "WP-A.localhost, wp-b.localhost",
      NODE_EXTRA_CA_CERTS: "/ca.crt",
    });
    expect(dev.devPrivateHosts).toEqual(["wp-a.localhost", "wp-b.localhost"]);
  });

  it("refuses a lease shorter than three CMS timeouts", () => {
    expect(() =>
      loadConfig({ LEVYRAIL_WORKER_LEASE_SECONDS: "30", LEVYRAIL_CMS_TIMEOUT_MS: "15000" }),
    ).toThrow(/three CMS timeouts/);
    expect(
      loadConfig({ LEVYRAIL_WORKER_LEASE_SECONDS: "45", LEVYRAIL_CMS_TIMEOUT_MS: "15000" })
        .leaseSeconds,
    ).toBe(45);
  });
});

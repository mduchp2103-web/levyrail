// ADR-001b / ADR-001c §4: startup checks shared by the API and the worker.
import { describe, expect, it } from "vitest";
import { RuntimeEnvError, checkRuntimeEnv } from "../src/index.js";

const code = (env: Record<string, string | undefined>) => {
  try {
    checkRuntimeEnv(env);
    return "ok";
  } catch (e) {
    return e instanceof RuntimeEnvError ? e.code : "other";
  }
};

describe("checkRuntimeEnv", () => {
  it("unset LEVYRAIL_ENV means production; an explicit empty value refuses", () => {
    expect(checkRuntimeEnv({}).env).toBe("production");
    expect(code({ LEVYRAIL_ENV: "" })).toBe("unknown_levyrail_env");
  });

  it("refuses any value outside the list, including near misses", () => {
    for (const v of ["dev", "Development", "prod", "staging ", "local", "test"])
      expect(code({ LEVYRAIL_ENV: v })).toBe("unknown_levyrail_env");
    for (const v of ["development", "staging", "production"])
      expect(code({ LEVYRAIL_ENV: v })).toBe("ok");
  });

  it("dev hosts and a dev CA only in development", () => {
    for (const v of [undefined, "staging", "production"]) {
      const base = v === undefined ? {} : { LEVYRAIL_ENV: v };
      expect(code({ ...base, LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost" })).toBe(
        "dev_hosts_outside_development",
      );
      expect(code({ ...base, NODE_EXTRA_CA_CERTS: "/run/ca.crt" })).toBe(
        "dev_ca_outside_development",
      );
    }
    const dev = checkRuntimeEnv({
      LEVYRAIL_ENV: "development",
      LEVYRAIL_DEV_PRIVATE_HOSTS: " WP-A.localhost ,wp-b.localhost,",
      NODE_EXTRA_CA_CERTS: "/run/ca.crt",
    });
    expect(dev.devPrivateHosts).toEqual(["wp-a.localhost", "wp-b.localhost"]);
  });

  it("messages name the variable, never its value", () => {
    try {
      checkRuntimeEnv({ LEVYRAIL_ENV: "s3cr3t-value" });
    } catch (e) {
      expect(String(e)).not.toContain("s3cr3t-value");
    }
  });
});

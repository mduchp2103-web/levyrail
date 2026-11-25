// The API refuses to start on a bad runtime environment (ADR-001c §4), like the worker.
import { RuntimeEnvError } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { apiRuntime, listen } from "../src/server.js";

describe("API startup check", () => {
  it("refuses unknown LEVYRAIL_ENV, dev hosts or a dev CA outside development", () => {
    const app = { fetch: () => new Response("") };
    for (const env of [
      { LEVYRAIL_ENV: "dev" },
      { LEVYRAIL_ENV: "staging", LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost" },
      { LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost" },
      { LEVYRAIL_ENV: "production", NODE_EXTRA_CA_CERTS: "/ca.crt" },
    ])
      expect(() => listen(app, 0, env)).toThrow(RuntimeEnvError);
    expect(apiRuntime({}).env).toBe("production");
    expect(apiRuntime({ LEVYRAIL_ENV: "development", NODE_EXTRA_CA_CERTS: "/ca.crt" }).env).toBe(
      "development",
    );
  });
});
